import {
  createPlugin,
  createRoutableExtension,
  createApiFactory,
  discoveryApiRef,
  fetchApiRef,
} from '@backstage/core-plugin-api';

import { rootRouteRef } from './routes';
import { DevLakeDoraClient, devlakeDoraApiRef } from './api';

export const devlakeDoraPlugin = createPlugin({
  id: 'devlake-dora',
  routes: {
    root: rootRouteRef,
  },
  apis: [
    createApiFactory({
      api: devlakeDoraApiRef,
      deps: {
        discoveryApi: discoveryApiRef,
        fetchApi: fetchApiRef,
      },
      factory: ({ discoveryApi, fetchApi }) =>
        new DevLakeDoraClient({ discoveryApi, fetchApi }),
    }),
  ],
});

export const DevlakeDoraPage = devlakeDoraPlugin.provide(
  createRoutableExtension({
    name: 'DevlakeDoraPage',
    component: () =>
      import('./components/ExampleComponent').then(m => m.ExampleComponent),
    mountPoint: rootRouteRef,
  }),
);
