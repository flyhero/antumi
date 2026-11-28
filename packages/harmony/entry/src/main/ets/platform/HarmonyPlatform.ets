import { asset } from '@kit.AssetStoreKit';
import { preferences } from '@kit.ArkData';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { bundleManager, common } from '@kit.AbilityKit';
import { utf8Decode, utf8Encode } from '../link/bytes';
import { MobileHello } from '../link/pairing';
import { Session, SessionPlatform, SessionStore } from '../session/session';
import { harmonySocket } from './HarmonySocket';

const NOT_FOUND = 24000002;

// The phone's key and the computers it paired with go in the system's asset store, this device
// only and readable once it was first unlocked, never into a backup: a new phone pairs again. As
// the Android app keeps them in the Keystore.
class HarmonyStore implements SessionStore {
  private readonly files: preferences.Preferences;

  constructor(context: common.UIAbilityContext) {
    this.files = preferences.getPreferencesSync(context, { name: 'antumi' });
  }

  private alias(name: string): Uint8Array {
    return utf8Encode(`antumi.${name}`);
  }

  readSecret(name: string): string | null {
    const query: asset.AssetMap = new Map();
    query.set(asset.Tag.ALIAS, this.alias(name));
    query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    try {
      const found: asset.AssetMap[] = asset.querySync(query);
      if (found.length === 0) return null;
      const secret = found[0].get(asset.Tag.SECRET);
      return secret instanceof Uint8Array ? utf8Decode(secret) : null;
    } catch (error) {
      if ((error as BusinessError).code !== NOT_FOUND) console.error(`[antumi] asset query failed: ${JSON.stringify(error)}`);
      return null;
    }
  }

  writeSecret(name: string, value: string): void {
    const query: asset.AssetMap = new Map();
    query.set(asset.Tag.ALIAS, this.alias(name));
    try {
      asset.removeSync(query);
    } catch (error) {
      if ((error as BusinessError).code !== NOT_FOUND) console.error(`[antumi] asset remove failed: ${JSON.stringify(error)}`);
    }
    const item: asset.AssetMap = new Map();
    item.set(asset.Tag.ALIAS, this.alias(name));
    item.set(asset.Tag.SECRET, utf8Encode(value));
    item.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
    try {
      asset.addSync(item);
    } catch (error) {
      // The key still serves this run; the next would need pairing again.
      console.error(`[antumi] asset add failed, ${name} is kept for this run only: ${JSON.stringify(error)}`);
    }
  }

  read(name: string): string | null {
    const value = this.files.getSync(name, '');
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  write(name: string, value: string): void {
    this.files.putSync(name, value);
    this.files.flush().catch((error: BusinessError) => console.error(`[antumi] preferences flush failed: ${error.message}`));
  }
}

function random(length: number): Uint8Array {
  return cryptoFramework.createRandom().generateRandomSync(length).data;
}

function appVersion(): string {
  try {
    return bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT).versionName;
  } catch {
    return '';
  }
}

// What the computer's phone list shows for this one: the phone's market name, as Android does.
function hello(): MobileHello {
  const name = deviceInfo.marketName.length > 0 ? deviceInfo.marketName : deviceInfo.productModel;
  return { name: name.length > 0 ? name.slice(0, 100) : 'HarmonyOS', platform: 'other', app: `harmony ${appVersion()}`.slice(0, 50) };
}

let shared: Session | null = null;

// The app's one session, made and booted on first use.
export function appSession(context: common.UIAbilityContext): Session {
  if (shared !== null) return shared;
  const platform: SessionPlatform = {
    socket: harmonySocket,
    random: random,
    store: new HarmonyStore(context),
    hello: hello(),
    now: (): number => Date.now()
  };
  const session = new Session(platform);
  shared = session;
  session.boot();
  return session;
}

export function existingSession(): Session | null {
  return shared;
}
