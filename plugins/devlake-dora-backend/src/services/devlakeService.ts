import { Pool } from 'mysql2/promise';
import { DoraMetrics } from '../types';

export class DevLakeService {
  constructor(private readonly db: Pool) {}
  async getMetrics(repo: string, application?: string): Promise<DoraMetrics> {
    console.log('application parameter =', application);
    console.log('================================');
    console.log('Repository :', repo);
    console.log('Application:', application);

    /**
     * Resolve DevLake project
     */
    const [projectRows] = await this.db.query(
      `
      SELECT pm.project_name
      FROM _tool_github_repos gr
      JOIN project_mapping pm
        ON pm.row_id = CONCAT(
          'github:GithubRepo:',
          gr.connection_id,
          ':',
          gr.github_id
        )
      WHERE gr.name = ?
        AND pm.\`table\` = 'repos'
      LIMIT 1
      `,
      [repo],
    );

    const projectName = (projectRows as any[])[0]?.project_name;

    if (!projectName) {
      return {
        repository: {
          githubRepo: repo,
          argoApplication: '',
        },

        dora: {
          deploymentFrequency: 0,
          leadTime: null,
          changeFailureRate: null,
        },

        github: {
          openPullRequests: 0,
          mergedPullRequests: 0,
          commitsLast30Days: 0,
          activeContributors: 0,
          lastPullRequest: null,
        },

        deploymentInsights: {
          deploymentsToday: 0,
          deploymentsThisWeek: 0,
          lastDeployment: null,
          rollbackCount: 0,
        },

        releasePromotions: [],
      };
    }

    /**
     * Resolve GitHub ID
     */
    const [githubRows] = await this.db.query(
      `
      SELECT github_id
      FROM _tool_github_repos
      WHERE name = ?
      LIMIT 1
      `,
      [repo],
    );

    const githubId = (githubRows as any[])[0]?.github_id;

    /**
     * Resolve ArgoCD application
     */
    const [argoRows] = await this.db.query(
      `
      SELECT row_id
      FROM project_mapping
      WHERE project_name = ?
        AND \`table\` = '_tool_argocd_applications'
      LIMIT 1
      `,
      [projectName],
    );

    const resolvedApplication = (argoRows as any[])[0]?.row_id ?? '';

    const argoApplication = application ?? resolvedApplication;

    console.log('Resolved Application:', resolvedApplication);
    console.log('Using Application:', argoApplication);

    /**
     * -----------------------------
     * GitHub Metrics
     * -----------------------------
     */

    const [openPrRows] = await this.db.query(
      `
      SELECT COUNT(*) AS openPullRequests
      FROM _tool_github_pull_requests
      WHERE repo_id = ?
        AND state = 'OPEN'
      `,
      [githubId],
    );

    const openPullRequests = (openPrRows as any[])[0]?.openPullRequests ?? 0;

    const [mergedPrRows] = await this.db.query(
      `
      SELECT COUNT(*) AS mergedPullRequests
      FROM _tool_github_pull_requests
      WHERE repo_id = ?
        AND state = 'MERGED'
      `,
      [githubId],
    );

    const mergedPullRequests =
      (mergedPrRows as any[])[0]?.mergedPullRequests ?? 0;

    const [lastPullRequestRows] = await this.db.query(
      `
      SELECT github_created_at
      FROM _tool_github_pull_requests
      WHERE repo_id = ?
      ORDER BY github_created_at DESC
      LIMIT 1
      `,
      [githubId],
    );

    const lastPullRequest =
      (lastPullRequestRows as any[])[0]?.github_created_at ?? null;

    const [commitRows] = await this.db.query(
      `
      SELECT COUNT(*) AS commitsLast30Days
      FROM _tool_github_commits
      WHERE authored_date >=
        DATE_SUB(NOW(), INTERVAL 30 DAY)
      `,
    );

    const commitsLast30Days = (commitRows as any[])[0]?.commitsLast30Days ?? 0;

    const [contributorRows] = await this.db.query(
      `
      SELECT COUNT(DISTINCT author_name)
      AS activeContributors
      FROM _tool_github_commits
      WHERE authored_date >=
        DATE_SUB(NOW(), INTERVAL 30 DAY)
      `,
    );

    const activeContributors =
      (contributorRows as any[])[0]?.activeContributors ?? 0;

    const githubTrend = [
      {
        metric: 'Open PRs',
        value: openPullRequests,
      },
      {
        metric: 'Merged PRs',
        value: mergedPullRequests,
      },
      {
        metric: 'Commits',
        value: commitsLast30Days,
      },
      {
        metric: 'Contributors',
        value: activeContributors,
      },
    ];
    /**
     * -----------------------------
     * Lead Time
     * -----------------------------
     */
    const [leadTimeRows] = await this.db.query(
      `
      SELECT AVG(pr_cycle_time) / 3600 AS leadTimeHours
      FROM project_pr_metrics
      WHERE project_name = ?
      `,
      [projectName],
    );

    const leadTimeValue = (leadTimeRows as any[])[0]?.leadTimeHours;

    const leadTime =
      leadTimeValue !== null && leadTimeValue !== undefined
        ? Number(leadTimeValue)
        : null;

    /**
     * -----------------------------
     * Change Failure Rate
     * -----------------------------
     */
    const [failureRows] = await this.db.query(
      `
      SELECT
        ROUND(
          COALESCE(
            SUM(
              CASE
                WHEN result <> 'SUCCESS'
                THEN 1
                ELSE 0
              END
            ) * 100.0 /
            NULLIF(COUNT(*), 0),
            0
          ),
          2
        ) AS changeFailureRate
      FROM cicd_deployments
      WHERE cicd_scope_id LIKE ?
      `,
      [`%${argoApplication}%`],
    );

    const changeFailureRate = Number(
      (failureRows as any[])[0]?.changeFailureRate ?? 0,
    );

    /**
     * -----------------------------
     * Deployment Frequency
     * -----------------------------
     */
    // A real deployment is a successful ArgoCD sync operation that actually
    // deployed a container image. The `gitops-root` meta application and other
    // bookkeeping operations carry no image and must be excluded.
    const [deploymentRows] = await this.db.query(
      `
      SELECT COUNT(*) AS deploymentFrequency
      FROM _tool_argocd_sync_operations
      WHERE application_name = ?
        AND phase = 'Succeeded'
        AND container_images IS NOT NULL
        AND CONVERT_TZ(finished_at, '+00:00', '+05:30') >=
            CONVERT_TZ(NOW(), '+00:00', '+05:30') - INTERVAL 6 DAY
      `,
      [argoApplication],
    );

    const deploymentFrequency =
      (deploymentRows as any[])[0]?.deploymentFrequency ?? 0;

    /**
     * -----------------------------
     * Deployment Trend (Last 7 Days)
     * -----------------------------
     */

    const [deploymentTrendRows] = await this.db.query(
      `
      SELECT
          DATE(CONVERT_TZ(finished_at, '+00:00', '+05:30')) AS deploymentDate,
          COUNT(*) AS deployments
      FROM _tool_argocd_sync_operations
      WHERE application_name = ?
        AND phase = 'Succeeded'
        AND container_images IS NOT NULL
        AND DATE(CONVERT_TZ(finished_at, '+00:00', '+05:30')) BETWEEN
            DATE(CONVERT_TZ(NOW(), '+00:00', '+05:30')) - INTERVAL 6 DAY
            AND DATE(CONVERT_TZ(NOW(), '+00:00', '+05:30'))
      GROUP BY DATE(CONVERT_TZ(finished_at, '+00:00', '+05:30'))
      ORDER BY deploymentDate
      `,
      [argoApplication],
    );

    const deploymentTrend = (deploymentTrendRows as any[]).map(row => ({
      day: new Date(row.deploymentDate).toLocaleDateString('en-US', {
        weekday: 'short',
      }),
      deployments: Number(row.deployments),
    }));
    /**
     * -----------------------------
     * Deployments Today
     * -----------------------------
     */
    const [todayRows] = await this.db.query(
      `
      SELECT COUNT(*) AS deploymentsToday
      FROM _tool_argocd_sync_operations
      WHERE application_name = ?
        AND phase = 'Succeeded'
        AND container_images IS NOT NULL
        AND DATE(CONVERT_TZ(finished_at, '+00:00', '+05:30')) =
            DATE(CONVERT_TZ(NOW(), '+00:00', '+05:30'))
      `,
      [argoApplication],
    );

    const deploymentsToday = (todayRows as any[])[0]?.deploymentsToday ?? 0;

    /**
     * -----------------------------
     * Deployments This Week
     * -----------------------------
     */
    const [weekRows] = await this.db.query(
      `
      SELECT COUNT(*) AS deploymentsThisWeek
      FROM _tool_argocd_sync_operations
      WHERE application_name = ?
        AND phase = 'Succeeded'
        AND container_images IS NOT NULL
        AND YEARWEEK(CONVERT_TZ(finished_at, '+00:00', '+05:30'), 1) =
            YEARWEEK(CONVERT_TZ(NOW(), '+00:00', '+05:30'), 1)
      `,
      [argoApplication],
    );

    const deploymentsThisWeek =
      (weekRows as any[])[0]?.deploymentsThisWeek ?? 0;

    /**
     * -----------------------------
     * Last Deployment
     * -----------------------------
     */
    const [lastDeploymentRows] = await this.db.query(
      `
      SELECT MAX(finished_at) AS finished_at
      FROM _tool_argocd_sync_operations
      WHERE application_name = ?
        AND phase = 'Succeeded'
        AND container_images IS NOT NULL
      `,
      [argoApplication],
    );

    const lastDeployment =
      (lastDeploymentRows as any[])[0]?.finished_at ?? null;

    /**
     * -----------------------------
     * Rollback Count
     * -----------------------------
     */
    const rollbackCount = 0;

    /**
     * -----------------------------
     * Release Promotion History
     * -----------------------------
     */
    const appBaseName = (argoApplication || application || repo).replace(
      /-(dev|qa|prod)$/i,
      '',
    );
    const devApp = `${appBaseName}-dev`;
    const qaApp = `${appBaseName}-qa`;
    const prodApp = `${appBaseName}-prod`;

    const [promotionRows] = await this.db.query(
      `
      -- Release history is listed one row per image version. The image tag
      -- recorded in _tool_argocd_sync_operations.container_images reflects the
      -- Helm chart targetRevision and can disagree with the image that was
      -- actually deployed (e.g. dev showed 0.0.12 while ArgoCD actually synced
      -- backstage2026/inventory-batch:0.0.13). The raw layer
      -- (_raw_argocd_api_sync_operations) contains the real pod images from the
      -- sync result ($.syncResult.resources[*].images), so prefer that and fall
      -- back to container_images when the raw layer has been pruned. Each
      -- environment reports the latest successful deployment of each version
      -- and the versions seen in any environment are unioned, collapsing
      -- repeated deployments of the same tag into a single row showing when
      -- that version most recently reached each environment.
      WITH raw_img AS (
          SELECT DISTINCT
              JSON_UNQUOTE(JSON_EXTRACT(r.params, '$.Name')) AS application_name,
              STR_TO_DATE(
                  JSON_UNQUOTE(JSON_EXTRACT(CONVERT(r.data USING utf8mb4), '$.startedAt')),
                  '%Y-%m-%dT%H:%i:%s'
              ) AS started_at,
              SUBSTRING_INDEX(
                  JSON_UNQUOTE(
                      JSON_EXTRACT(
                          JSON_EXTRACT(CONVERT(r.data USING utf8mb4), '$.syncResult.resources[*].images'),
                          '$[0][0]'
                      )
                  ),
                  ':',
                  -1
              ) AS image_version
          FROM _raw_argocd_api_sync_operations r
          WHERE JSON_UNQUOTE(JSON_EXTRACT(CONVERT(r.data USING utf8mb4), '$.phase')) = 'Succeeded'
            AND JSON_EXTRACT(CONVERT(r.data USING utf8mb4), '$.syncResult.resources[*].images') IS NOT NULL
      ),
      deployments AS (
          SELECT
              t.application_name,
              t.finished_at,
              COALESCE(
                  ri.image_version,
                  SUBSTRING_INDEX(
                      JSON_UNQUOTE(JSON_EXTRACT(t.container_images, '$[0]')),
                      ':',
                      -1
                  )
              ) AS image_version
          FROM _tool_argocd_sync_operations t
          LEFT JOIN raw_img ri
              ON ri.application_name = t.application_name
             AND ri.started_at = t.started_at
          WHERE t.phase = 'Succeeded'
            AND t.container_images IS NOT NULL
            AND t.application_name IN (?, ?, ?)
      ),
      dev_ops AS (
          SELECT image_version, MAX(finished_at) AS dev_deployed
          FROM deployments
          WHERE application_name = ?
          GROUP BY image_version
      ),
      qa_ops AS (
          SELECT image_version, MAX(finished_at) AS qa_deployed
          FROM deployments
          WHERE application_name = ?
          GROUP BY image_version
      ),
      prod_ops AS (
          SELECT image_version, MAX(finished_at) AS prod_deployed
          FROM deployments
          WHERE application_name = ?
          GROUP BY image_version
      ),
      all_versions AS (
          SELECT image_version FROM dev_ops
          UNION
          SELECT image_version FROM qa_ops
          UNION
          SELECT image_version FROM prod_ops
      )
      SELECT
          v.image_version,
          d.dev_deployed,
          q.qa_deployed,
          p.prod_deployed,
          ROUND(
              TIMESTAMPDIFF(
                  SECOND,
                  d.dev_deployed,
                  q.qa_deployed
              ) / 60,
              2
          ) AS dev_to_qa_minutes,
          ROUND(
              TIMESTAMPDIFF(
                  SECOND,
                  q.qa_deployed,
                  p.prod_deployed
              ) / 60,
              2
          ) AS qa_to_prod_minutes,
          ROUND(
              TIMESTAMPDIFF(
                  SECOND,
                  d.dev_deployed,
                  p.prod_deployed
              ) / 60,
              2
          ) AS dev_to_prod_minutes,
          CASE
              WHEN q.qa_deployed IS NULL
              THEN 'Waiting for QA'
              WHEN p.prod_deployed IS NULL
              THEN 'Waiting for Prod'
              ELSE 'Completed'
          END AS promotion_status

      FROM all_versions v
      LEFT JOIN dev_ops d
          ON v.image_version = d.image_version
      LEFT JOIN qa_ops q
          ON v.image_version = q.image_version
      LEFT JOIN prod_ops p
          ON v.image_version = p.image_version

      ORDER BY
          COALESCE(
              d.dev_deployed,
              q.qa_deployed,
              p.prod_deployed
          ) DESC
      LIMIT 10;
      `,
      [devApp, qaApp, prodApp, devApp, qaApp, prodApp],
    );

    const releasePromotions = (promotionRows as any[]).map(row => ({
      imageVersion: row.image_version,
      revision: '',
      devDeployed: row.dev_deployed,
      qaDeployed: row.qa_deployed,
      prodDeployed: row.prod_deployed,
      devToQaMinutes: row.dev_to_qa_minutes,
      qaToProdMinutes: row.qa_to_prod_minutes,
      devToProdMinutes: row.dev_to_prod_minutes,
      promotionStatus: row.promotion_status,
    }));
    /**
     * Final Response
     */
    return {
      repository: {
        githubRepo: repo,
        argoApplication,
      },

      dora: {
        deploymentFrequency,
        leadTime,
        changeFailureRate,
      },

      github: {
        openPullRequests,
        mergedPullRequests,
        commitsLast30Days,
        activeContributors,
        lastPullRequest,
      },

      deploymentInsights: {
        deploymentsToday,
        deploymentsThisWeek,
        lastDeployment,
        rollbackCount,
      },

      deploymentTrend,
      githubTrend,

      releasePromotions,
    };
  }
}
