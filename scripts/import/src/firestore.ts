import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Firestore } from '@google-cloud/firestore';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';

const execFileP = promisify(execFile);

/**
 * Firestore client authenticated with the caller's gcloud login. No key files:
 * the access token comes from `gcloud auth print-access-token` and is refreshed
 * the same way when it nears expiry.
 */
export function openFirestore(projectId: string, gcloudBin: string): Firestore {
  const client = new OAuth2Client();
  const fetchToken = async () => {
    const { stdout } = await execFileP(gcloudBin, ['auth', 'print-access-token'], { timeout: 60_000 });
    const token = stdout.trim();
    if (!token) throw new Error('gcloud returned an empty access token');
    // gcloud tokens last an hour; refresh well before that.
    return { access_token: token, expiry_date: Date.now() + 40 * 60 * 1000 };
  };
  client.refreshHandler = fetchToken;
  // Forces the first request through refreshHandler.
  client.setCredentials({ access_token: 'pending', expiry_date: 1 });
  const auth = new GoogleAuth({ authClient: client, projectId });
  return new Firestore({
    projectId,
    // gax accepts a ready GoogleAuth instance; the typings do not list it.
    ...({ auth } as object),
    ignoreUndefinedProperties: false,
  });
}
