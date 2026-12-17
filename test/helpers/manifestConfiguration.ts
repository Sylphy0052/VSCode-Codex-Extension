import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ManifestConfigurationProperty {
  default?: unknown;
  type?: unknown;
}

interface ConfigurationSection {
  properties?: Record<string, ManifestConfigurationProperty>;
}

/**
 * `package.json` の `contributes.configuration` が宣言する設定を、区分をまたいで1つにまとめて返す。
 * 設定は区分ごとの配列で宣言している（Issue #2563）。単一オブジェクトの形も受け付ける。
 */
export function readManifestConfigurationProperties(): Record<
  string,
  ManifestConfigurationProperty
> {
  const manifest = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as {
    contributes: { configuration: ConfigurationSection | ConfigurationSection[] };
  };
  const sections = Array.isArray(manifest.contributes.configuration)
    ? manifest.contributes.configuration
    : [manifest.contributes.configuration];
  const merged: Record<string, ManifestConfigurationProperty> = {};
  for (const section of sections) {
    for (const [key, value] of Object.entries(section.properties ?? {})) {
      if (key in merged) {
        throw new Error(`設定 ${key} が複数の区分で宣言されている`);
      }
      merged[key] = value;
    }
  }
  return merged;
}
