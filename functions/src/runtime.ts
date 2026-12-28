/**
 * What the functions share per instance: the secrets, the Tesla token
 * manager, the usage meter and the command service. Kept apart from index.ts
 * so the MCP function can use the same ones without importing the callables.
 */
import { logger } from 'firebase-functions/v2';
import { defineSecret } from 'firebase-functions/params';
import { ProxyClient, metadataIdToken, proxyBase } from './commands/proxy';
import { CommandService } from './commands/service';
import { appConfigCache, db } from './firebase';
import { webPushSender } from './notify/send';
import { refreshVehicle, type Runtime } from './poller/run';
import { TeslaClient } from './tesla/client';
import { FirestoreTokens } from './tesla/tokens';
import { UsageMeter } from './usage';

export const TESLA_CLIENT_ID = defineSecret('TESLA_CLIENT_ID');
export const TESLA_CLIENT_SECRET = defineSecret('TESLA_CLIENT_SECRET');
export const VAPID_PRIVATE_KEY = defineSecret('VAPID_PRIVATE_KEY');

/** Secrets a function needs to send a command and refresh the car afterwards. */
export const COMMAND_SECRETS = [TESLA_CLIENT_ID, VAPID_PRIVATE_KEY];

// One of each per instance, so warm invocations reuse the token and the meter.
export const meter = new UsageMeter();
let tokens: FirestoreTokens | undefined;
let commands: CommandService | undefined;

export function teslaTokens(): FirestoreTokens {
  tokens ??= new FirestoreTokens(db(), () => TESLA_CLIENT_ID.value().trim());
  return tokens;
}

export function invalidateTeslaTokens(): void {
  tokens?.invalidate();
}

export function runtime(): Runtime {
  return {
    fs: db(),
    tesla: new TeslaClient(teslaTokens(), meter.record),
    meter,
    sender: webPushSender(VAPID_PRIVATE_KEY.value().trim()),
    now: Date.now,
  };
}

/** Needs COMMAND_SECRETS bound to the calling function. */
export function commandService(): CommandService {
  commands ??= new CommandService({
    fs: db(),
    tesla: new TeslaClient(teslaTokens(), meter.record),
    sender: new ProxyClient(teslaTokens(), metadataIdToken(proxyBase()), meter.record),
    meter,
    timezone: async () => (await appConfigCache.get()).timezone,
    // The poller's manual refresh: one paid sample, inside the same spend cap.
    refresh: async (vin) => (await refreshVehicle(runtime(), vin, false)).ok,
    log: (message, fields) => logger.info(message, fields ?? {}),
  });
  return commands;
}
