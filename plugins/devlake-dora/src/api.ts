import {
  createApiRef,
  DiscoveryApi,
  FetchApi,
} from '@backstage/core-plugin-api';
import { ReleasePromotion } from './types';

export const devlakeDoraApiRef = createApiRef<DevLakeDoraApi>({
  id: 'plugin.devlake-dora.service',
});

export interface DoraMetrics {
  repository: {
    githubRepo: string;
    argoApplication: string;
  };

  dora: {
    deploymentFrequency: number;
    leadTime: number | null;
    changeFailureRate: number | null;
  };

  github: {
    openPullRequests: number | null;
    mergedPullRequests: number | null;
    commitsLast30Days: number | null;
    activeContributors: number | null;
    lastPullRequest: string | null;
  };

  deploymentInsights: {
    deploymentsToday: number;
    deploymentsThisWeek: number;
    lastDeployment: string | null;
    rollbackCount: number;
  };
  releasePromotions: ReleasePromotion[];
}

export interface DevLakeDoraApi {
  getDoraMetrics(project: string, application?: string): Promise<DoraMetrics>;
}

export class DevLakeDoraClient implements DevLakeDoraApi {
  private readonly discoveryApi: DiscoveryApi;
  private readonly fetchApi: FetchApi;

  constructor(options: { discoveryApi: DiscoveryApi; fetchApi: FetchApi }) {
    this.discoveryApi = options.discoveryApi;
    this.fetchApi = options.fetchApi;
  }

  async getDoraMetrics(
    project: string,
    application?: string,
  ): Promise<DoraMetrics> {
    // Resolve the backend base URL (e.g. http://localhost:7007/api/devlake-dora)
    // from the configured backend.baseUrl instead of hardcoding a host/port,
    // so this keeps working in local and hosted environments.
    const baseUrl = await this.discoveryApi.getBaseUrl('devlake-dora');

    let url = `${baseUrl}/dora/${encodeURIComponent(project)}`;

    if (application) {
      url += `?application=${encodeURIComponent(application)}`;
    }

    console.log('Calling URL:', url);

    const response = await this.fetchApi.fetch(url);

    console.log('Status:', response.status);

    if (!response.ok) {
      const body = await response.text();
      throw new Error(
        body || `Failed to fetch DORA metrics (${response.status})`,
      );
    }

    return response.json();
  }
}
