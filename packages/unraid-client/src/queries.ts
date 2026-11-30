/**
 * The only GraphQL documents this client sends: queries, one root each, so a refusal of one
 * root cannot hide behind another's data. Checked against the Unraid API's published schema
 * (`api/generated-schema.graphql` in github.com/unraid/api).
 */
export const UNRAID_GRAPHQL_PATH = '/graphql';

export const UNRAID_HOST_QUERY = [
  'query UnraidHost {',
  '  info {',
  '    id',
  '    time',
  '    os { hostname release uptime }',
  '    system { manufacturer model virtual }',
  '    versions { core { unraid api kernel } }',
  '  }',
  '}'
].join('\n');

const DISK_FIELDS = 'id idx name device size status temp numErrors fsSize fsFree fsUsed fsType rotational type isSpinning';

export const UNRAID_ARRAY_QUERY = [
  'query UnraidArray {',
  '  array {',
  '    id',
  '    state',
  '    capacity {',
  '      kilobytes { free used total }',
  '      disks { free used total }',
  '    }',
  '    parityCheckStatus { date duration speed status errors progress correcting paused running }',
  `    parities { ${DISK_FIELDS} }`,
  `    disks { ${DISK_FIELDS} }`,
  `    caches { ${DISK_FIELDS} }`,
  '  }',
  '}'
].join('\n');

export const UNRAID_CONTAINERS_QUERY = [
  'query UnraidContainers {',
  '  docker {',
  '    id',
  '    containers {',
  '      id names image created state status autoStart isUpdateAvailable isRebuildReady',
  '      ports { ip privatePort publicPort type }',
  '    }',
  '  }',
  '}'
].join('\n');

export const UNRAID_QUERIES = {
  'host.read': UNRAID_HOST_QUERY,
  'array.read': UNRAID_ARRAY_QUERY,
  'containers.list': UNRAID_CONTAINERS_QUERY
} as const;
