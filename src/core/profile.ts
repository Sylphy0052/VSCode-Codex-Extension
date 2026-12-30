import type { Profile } from '../shared/model';

/** CLIが返した設定を、前に返した物に重ねる。返さなかった値は、前のまま残す。 */
export function mergeProfile(before: Profile | undefined, next: Profile): Profile {
  const { model, permission = before?.permission } = next;
  const named = model === undefined ? before : next;
  const { effort } = 'effort' in next ? next : (before ?? {});
  return {
    ...(named?.model === undefined ? {} : { model: named.model }),
    ...(named?.isModelAsked === true ? { isModelAsked: true } : {}),
    ...(permission === undefined ? {} : { permission }),
    ...(effort === undefined ? {} : { effort }),
  };
}
