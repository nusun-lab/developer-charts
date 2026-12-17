const assert = require('node:assert/strict');
const YAML = require('yaml');
const {
  chartValues, fixture, lint, render, renderFailure, resource,
} = require('./helpers/helm');

function hasInlineTaskSpec(value) {
  if (Array.isArray(value)) return value.some(hasInlineTaskSpec);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) =>
    key === 'taskSpec' || hasInlineTaskSpec(child));
}

function buildValues(profile = 'quarkus-jvm') {
  const values = chartValues('charts/component/container');
  assert.equal(values.implementationProfile, 'quarkus-camel-openapi');
  assert.deepEqual(values.runtime.health, {
    initialDelaySeconds: 10,
    periodSeconds: 10,
  });
  values.systemName = 'orders';
  values.componentName = 'checkout';
  values.namespace = 'orders-build';
  values.environment = 'sandbox';
  values.build.enabled = true;
  values.build.profile = profile;
  values.build.environment = 'sandbox';
  values.image.tag = 'latest';
  values.runtime.imagePullSecretNames = ['runtime-pull-auth'];
  values.runtime.envFromSecretNames = ['checkout-runtime'];
  return values;
}

function promotionValues(tag = 'v1.2.3') {
  const values = buildValues();
  values.build.enabled = false;
  values.environment = 'stage';
  values.namespace = 'orders-preprod';
  values.image.tag = tag;
  values.promotion.sourceEnvironment = 'sandbox';
  return values;
}

function resolvedTask(task) {
  return Object.fromEntries(task.taskRef.params.map(param => [param.name, param.value]));
}

test('environment-only container state creates an ImageStream without a workload', () => {
  const values = chartValues('charts/component/container');
  values.systemName = 'orders';
  values.componentName = 'checkout';
  values.namespace = 'orders-preprod';
  values.environment = 'stage';
  values.build.enabled = false;
  values.build.environment = 'sandbox';

  lint('charts/component/container', values);
  const resources = render('charts/component/container', values);
  resource(resources, 'ImageStream', 'checkout');
  assert.deepEqual(resources.map(item => item.kind), ['ImageStream']);
});

test.each([
  ['quarkus-jvm', 'maven', 'registry.access.redhat.com/ubi9/openjdk-21:1.24',
    './src/main/docker/Dockerfile.jvm', '/q/health/ready', '/q/health/live', 9000],
  ['quarkus-native', 'maven', 'quay.io/quarkus/ubi9-quarkus-mandrel-builder-image:jdk-21',
    './src/main/docker/Dockerfile.native', '/q/health/ready', '/q/health/live', 9000],
  ['spring-boot', 'maven', 'registry.access.redhat.com/ubi9/openjdk-21:1.24',
    './src/main/docker/Dockerfile', '/actuator/health/readiness',
    '/actuator/health/liveness', 8081],
  ['nodejs', 'nodejs', null, './Dockerfile', '/health/ready', '/health/live', 8080],
])('container chart resolves the %s approved recipe', (
  profile, packageTaskName, builderImage, dockerfile, readinessPath, livenessPath, healthPort,
) => {
  const values = buildValues(profile);
  values.implementationProfile = profile === 'spring-boot'
    ? 'spring-boot-openapi'
    : profile === 'nodejs' ? 'nodejs-openapi' : 'quarkus-camel-openapi';
  lint('charts/component/container', values);
  const resources = render('charts/component/container', values);
  const pipeline = resource(resources, 'Pipeline', 'checkout');
  const packageTask = pipeline.spec.tasks.find(task => task.name === 'package');
  assert.deepEqual(resolvedTask(packageTask), {
    kind: 'task',
    name: packageTaskName,
    namespace: 'tekton-tasks',
  });
  const params = Object.fromEntries(packageTask.params.map(param => [param.name, param.value]));
  if (builderImage) assert.equal(params.MAVEN_IMAGE, builderImage);
  else {
    assert.match(params.SCRIPT, /npm ci[\s\S]*npm test/);
    assert.doesNotMatch(params.SCRIPT, /npm run build/);
  }
  const buildah = pipeline.spec.tasks.find(task => task.name === 'build-and-push');
  assert.equal(buildah.params.find(param => param.name === 'DOCKERFILE').value, dockerfile);

  const container = resource(resources, 'Deployment', 'checkout').spec.template.spec.containers[0];
  assert.equal(container.readinessProbe.httpGet.path, readinessPath);
  assert.equal(container.livenessProbe.httpGet.path, livenessPath);
  assert.equal(container.readinessProbe.httpGet.port, healthPort);
});

test('development build publishes the clone revision and routes to the selected pods', () => {
  const resources = render('charts/component/container', buildValues());
  const tasks = resource(resources, 'Pipeline', 'checkout').spec.tasks;
  const build = tasks.find(task => task.name === 'build-and-push');
  const latest = tasks.find(task => task.name === 'publish-latest');
  const image = '$(params.image-repository):git-$(tasks.clone.results.COMMIT)';
  assert.equal(build.params.find(param => param.name === 'IMAGE').value, image);
  assert.deepEqual(latest.runAfter, [build.name]);
  const copy = Object.fromEntries(latest.params.map(param => [param.name, param.value]));
  assert.equal(copy.SOURCE_IMAGE_URL, 'docker://' + image);
  assert.equal(copy.DESTINATION_IMAGE_URL, 'docker://$(params.image-repository):latest');

  const route = resource(resources, 'Route', 'checkout').spec;
  const service = resource(resources, 'Service', route.to.name).spec;
  const pod = resource(resources, 'Deployment', 'checkout').spec.template;
  assert.deepEqual(service.selector, {'app.kubernetes.io/name': 'checkout'});
  assert.equal(pod.metadata.labels['app.kubernetes.io/name'], 'checkout');
  const port = service.ports.find(item => item.name === route.port.targetPort);
  assert.ok(pod.spec.containers[0].ports.some(item => item.name === port.targetPort));
});

test('container chart renders shared delivery capabilities and runtime contracts', () => {
  const values = buildValues();
  lint('charts/component/container', values);
  const resources = render('charts/component/container', values);
  resource(resources, 'ImageStream', 'checkout');
  const pipeline = resource(resources, 'Pipeline', 'checkout');
  const taskNames = pipeline.spec.tasks.map(task => task.name);
  assert.ok(taskNames.includes('package'));
  assert.ok(taskNames.includes('build-and-push'));
  assert.ok(taskNames.includes('materialize-release'));
  resource(resources, 'Job', 'checkout-initial-build');
  resource(resources, 'Deployment', 'checkout');

  const pod = resource(resources, 'Deployment', 'checkout').spec.template.spec;
  assert.deepEqual(pod.imagePullSecrets, [{name: 'runtime-pull-auth'}]);
  assert.deepEqual(pod.containers[0].envFrom,
    [{secretRef: {name: 'checkout-runtime'}}]);

  const materialize = pipeline.spec.tasks.find(task => task.name === 'materialize-release');
  assert.doesNotMatch(YAML.stringify(materialize), /maven|buildah/i);
  assert.equal(materialize.taskRef.resolver, 'cluster');
  assert.deepEqual(resolvedTask(materialize), {
    kind: 'task',
    name: 'skopeo-copy',
    namespace: 'openshift-pipelines',
  });
  assert.doesNotMatch(YAML.stringify(materialize), /taskSpec|skopeo copy|quay\.io\/skopeo/i);
  const guard = pipeline.spec.tasks.find(task => task.name === 'assert-release-version');
  assert.deepEqual(resolvedTask(guard), {
    kind: 'task', name: 'assert-image-tag-compatible', namespace: 'tekton-tasks',
  });
  assert.deepEqual(materialize.runAfter, ['assert-release-version']);
  assert.match(Object.fromEntries(materialize.params.map(param => [param.name, param.value]))
    .SOURCE_IMAGE_URL, /@\$\(tasks\.assert-release-version\.results\.sourceDigest\)$/);
  for (const copyTaskName of ['publish-latest', 'materialize-release']) {
    const copyTask = pipeline.spec.tasks.find(task => task.name === copyTaskName);
    assert.deepEqual(copyTask.params.map(param => param.name), [
      'SOURCE_IMAGE_URL',
      'DESTINATION_IMAGE_URL',
      'SRC_TLS_VERIFY',
      'DEST_TLS_VERIFY',
    ]);
  }
  const restart = pipeline.spec.tasks.find(task => task.name === 'restart-runtime');
  assert.deepEqual(resolvedTask(restart), {
    kind: 'task', name: 'openshift-client', namespace: 'openshift-pipelines',
  });
  assert.match(restart.params.find(param => param.name === 'SCRIPT').value,
    /oc rollout restart[\s\S]*oc rollout status/);
  assert.equal(pipeline.spec.tasks.some(task => task.taskSpec), false);
  assert.equal(resources.some(item => item.kind === 'Secret'), false);
});

test('promoted container runtime omits build resources and produces stable release launchers', () => {
  const first = render('charts/component/container', promotionValues('v1.2.3'));
  const second = render('charts/component/container', promotionValues('v1.2.3'));
  const changed = render('charts/component/container', promotionValues('v1.2.4'));
  resource(first, 'ImageStream', 'checkout');
  resource(first, 'Deployment', 'checkout');
  const firstJob = resource(first, 'Job');
  const secondJob = resource(second, 'Job');
  const changedJob = resource(changed, 'Job');

  assert.equal(first.some(item =>
    ['Pipeline', 'EventListener', 'TriggerTemplate', 'TriggerBinding'].includes(item.kind)), false);
  assert.equal(firstJob.metadata.name, secondJob.metadata.name);
  assert.notEqual(firstJob.metadata.name, changedJob.metadata.name);
  assert.equal(firstJob.metadata.annotations['contract-first-idp.github.io/release-tag'], 'v1.2.3');
  assert.doesNotMatch(YAML.stringify(firstJob), /maven|buildah/i);
  assert.equal(first.some(item => item.kind === 'Secret'), false);

  assert.ok(firstJob.spec.template.spec.initContainers.some(container =>
    container.name === 'wait-for-promotion-pipeline'));
  assert.match(firstJob.spec.template.spec.containers[0].args.join('\n'), /tkn pipeline start/);
});

test('component promotion rejects mutable latest outside the build environment', () => {
  assert.match(renderFailure('charts/component/container', promotionValues('latest')),
    /promotion requires an immutable human release/);
});

test('developer charts use shared Tasks instead of defining their own', () => {
  const component = chartValues('charts/component/container');
  component.build.enabled = true;
  component.environment = component.build.environment;
  component.image.tag = 'latest';
  const rendered = [
    ...render('charts/component/container', component),
    ...render('charts/api/openapi', chartValues('charts/api/openapi')),
    ...render('charts/domain/environment', fixture('split-scm.yaml')),
    ...render('charts/system/environment', fixture('nonstandard-lifecycle.yaml')),
    ...render('charts/resource/postgresql', chartValues('charts/resource/postgresql')),
  ];
  assert.equal(rendered.some(resource => resource.kind === 'Task'), false,
    YAML.stringify(rendered.filter(resource => resource.kind === 'Task')));
  assert.equal(hasInlineTaskSpec(rendered), false);
});

test.each(['push', 'create'])('Component release webhook handles %s events', event => {
  const values = buildValues();
  if (event === 'create') values.build.webhook.releaseEvent = event;
  const listener = resource(render('charts/component/container', values), 'EventListener');
  const trigger = name => listener.spec.triggers.find(t => t.name === name).interceptors[0].params;
  const [filter, overlays] = trigger('release-tag');
  assert.match(trigger('main')[0].value, /refs\/heads\/main/);
  if (event === 'create') {
    assert.match(filter.value, /body.ref_type == 'tag'/);
    assert.match(filter.value, /has\(body.sha\)/);
    assert.doesNotMatch(filter.value, /body.after/);
    assert.equal(overlays.value[0].expression, "'refs/tags/' + body.ref");
    assert.equal(overlays.value[1].expression, 'body.ref');
  } else {
    assert.match(filter.value, /refs\/tags\//);
    assert.match(filter.value, /body.after != '0{40}'/);
    assert.equal(overlays.value[0].expression, 'body.ref');
  }
});

test('a platform can select a compatible restart Task without replacing the other Tasks', () => {
  const target = fixture('split-scm.yaml');
  const ns = 'platform-cli';
  target.spec.platform.build.deploymentUpdate.clientTaskNamespace = ns;
  const domain = render('charts/domain/environment', target);
  const systemValues = domain.find(r => r.kind === 'ApplicationSet')
    .spec.template.spec.sources[0].helm.valuesObject;
  const system = fixture('nonstandard-lifecycle.yaml');
  system.build.deploymentUpdate = systemValues.build.deploymentUpdate;
  const component = render('charts/system/environment', system)
    .find(r => r.kind === 'ApplicationSet' && r.metadata.name.endsWith('-components'));
  const values = buildValues();
  values.build.deploymentUpdate =
    component.spec.template.spec.sources[0].helm.valuesObject.build.deploymentUpdate;
  const pipeline = resource(render('charts/component/container', values), 'Pipeline', 'checkout');
  const task = name => pipeline.spec.tasks.find(t => t.name === name);
  assert.deepEqual(resolvedTask(task('restart-runtime')), {
    kind: 'task', name: 'openshift-client', namespace: ns,
  });
  assert.equal(resolvedTask(task('clone')).namespace, 'openshift-pipelines');
});
