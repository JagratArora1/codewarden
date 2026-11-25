import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/core';
import { z } from 'zod';

/**
 * The worker's GitHub access (task 4.7): the App's own credentials sign a JWT, which buys
 * short-lived installation tokens. Octokit caches tokens until shortly before they expire.
 * Responses are `unknown` here and validated with zod where they are used.
 */

/** The part of Octokit's `request` the activities use, so tests can pass a fake. */
export interface GitHubApi {
  request(
    route: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly status: number; readonly data: unknown }>;
}

export interface GitHub {
  /** REST access as one installation (contents read, pull requests and checks write). */
  api(installationId: number): GitHubApi;
  /** An installation access token, for git over HTTPS (the checkout). */
  installationToken(installationId: number): Promise<string>;
  /** The App's slug: its comments are by `<slug>[bot]`. */
  appSlug(): Promise<string>;
}

export interface GitHubAppCredentials {
  readonly appId: string;
  readonly privateKey: string;
}

const USER_AGENT = 'codewarden';

const AppSchema = z.object({ slug: z.string().regex(/^[a-z0-9-]{1,64}$/u) });

const wrap = (octokit: Octokit): GitHubApi => ({
  async request(route, params) {
    const response = await octokit.request(route, params);
    return { status: response.status, data: response.data as unknown };
  },
});

export function createGitHub(credentials: GitHubAppCredentials): GitHub {
  const auth = createAppAuth({ appId: credentials.appId, privateKey: credentials.privateKey });
  const perInstallation = new Map<number, GitHubApi>();
  let slug: Promise<string> | undefined;
  return {
    api(installationId) {
      let api = perInstallation.get(installationId);
      if (api === undefined) {
        api = wrap(
          new Octokit({
            authStrategy: createAppAuth,
            auth: { appId: credentials.appId, privateKey: credentials.privateKey, installationId },
            userAgent: USER_AGENT,
          }),
        );
        perInstallation.set(installationId, api);
      }
      return api;
    },
    async installationToken(installationId) {
      const { token } = await auth({ type: 'installation', installationId });
      return token;
    },
    appSlug() {
      slug ??= (async () => {
        const app = new Octokit({
          authStrategy: createAppAuth,
          auth: { appId: credentials.appId, privateKey: credentials.privateKey },
          userAgent: USER_AGENT,
        });
        return AppSchema.parse((await app.request('GET /app')).data).slug;
      })();
      return slug;
    },
  };
}

/** `owner/name` from the event; checked by the webhook parser, checked again here. */
export function ownerAndRepo(fullName: string): { readonly owner: string; readonly repo: string } {
  const match = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9_.-]{1,100})$/u.exec(fullName);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error('the repository name is not owner/name');
  }
  return { owner: match[1], repo: match[2] };
}
