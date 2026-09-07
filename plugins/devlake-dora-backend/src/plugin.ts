import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';

import { createRouter } from './router';

export const devlakeDoraPlugin = createBackendPlugin({
  pluginId: 'devlake-dora',

  register(env) {
    env.registerInit({
      deps: {
        httpRouter: coreServices.httpRouter,
        config: coreServices.rootConfig,
      },

      async init({ httpRouter, config }) {
        httpRouter.addAuthPolicy({
          path: '/dora/:repo',
          allow: 'unauthenticated',
        });

        httpRouter.addAuthPolicy({
          path: '/db-test',
          allow: 'unauthenticated',
        });

        httpRouter.use(await createRouter(config));
      },
    });
  },
});