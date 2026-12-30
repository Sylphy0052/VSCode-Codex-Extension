import type { Profile } from '../shared/model';

/** CLIが返した設定を、前に返した物に重ねる。返さなかった値は、前のまま残す。 */
export function mergeProfile(before: Profile | undefined, next: Profile): Profile {
  const { model = before?.model, permission = before?.permission } = next;
  return {
    ...(model === undefined ? {} : { model }),
    ...(permission === undefined ? {} : { permission }),
  };
}
