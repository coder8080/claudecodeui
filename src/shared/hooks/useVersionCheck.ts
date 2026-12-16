import { useState, useEffect } from 'react';

import { api } from '@/shared/api';
import { APP_VERSION, HEALTH_REQUEST_TIMEOUT_MS } from '@/shared/constants';
import type { InstallMode, ReleaseInfo } from '@/shared/types';

// GET /health .updateCheckDisabled ──→ gate ──┐
//                                             ├── latest > APP_VERSION? ──→ updateAvailable
// api.github.com releases/latest .tag_name ───┘                             "Update available"
//
// APP_VERSION comes from @/shared/constants, which reads the __APP_VERSION__
// define (vite.config.js) — it is frozen into the bundle at build time, which is
// why the opt-out travels over /health rather than a VITE_ variable.
//
// The gate (CLOUDCLI_DISABLE_UPDATE_CHECK / NO_UPDATE_NOTIFIER on the server)
// suppresses the GitHub poll and the "restart the server" hint: operators who
// set it manage updates and restarts themselves. If `/health` fails or times
// out we fail open into the pre-flag behavior rather than muting update checks
// forever.

// HEALTH_REQUEST_TIMEOUT_MS is generous on purpose: a tighter budget makes a
// cold or slow-but-healthy server look dead, and the bare catch below would then
// leave installMode at its 'git' default, which is what decides the upgrade
// command shown to the user.

/**
 * Compares the numeric `major.minor.patch` cores of two version strings.
 * A pre-release or build suffix (`1.37.11-coagent.12`, `1.38.0+sha`) is
 * ignored: a fork build or a local pre-release of the same core is not older
 * than that release. Parsing the suffix into a part used to turn `11-coagent`
 * into NaN, read as 0, so every suffixed build looked out of date.
 * @returns positive if v1 > v2, negative if v1 < v2, 0 if equal
 */
export const compareVersions = (v1: string, v2: string) => {
  const core = (version: string) => version
    .trim()
    .replace(/^v/i, '')
    .split(/[-+]/, 1)[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const parts1 = core(v1);
  const parts2 = core(v2);

  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 !== p2) return p1 - p2;
  }
  return 0;
};


export const useVersionCheck = (owner: string, repo: string) => {
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [releaseInfo, setReleaseInfo] = useState<ReleaseInfo | null>(null);
  const [installMode, setInstallMode] = useState<InstallMode>('git');
  const [runningVersion, setRunningVersion] = useState<string | null>(null);
  const [restartRequired, setRestartRequired] = useState(false);
  const [healthChecked, setHealthChecked] = useState(false);
  const [updateCheckDisabled, setUpdateCheckDisabled] = useState(false);

  useEffect(() => {
    const fetchHealth = async () => {
      try {
        const response = await api.health(AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS));
        const data = await response.json();
        if (data.installMode === 'npm' || data.installMode === 'git') {
          setInstallMode(data.installMode);
        }
        // `data.version` is the version the server process is actually running.
        // This module's `version` is baked into the frontend bundle at build
        // time, so it reflects the installed (on-disk) package. If they differ,
        // the package was updated but the server process was not restarted, and
        // DB-backed actions may silently fail until it is.
        const optedOut = data.updateCheckDisabled === true;
        if (typeof data.version === 'string' && data.version.length > 0) {
          setRunningVersion(data.version);
          setRestartRequired(!optedOut && data.version !== APP_VERSION);
        }
        setUpdateCheckDisabled(optedOut);
      } catch {
        // Default to git / no restart hint on error
      } finally {
        // Set on both paths: a broken or hung /health must fail open into the
        // pre-flag behavior, never silently mute update checks forever.
        setHealthChecked(true);
      }
    };
    fetchHealth();
  }, []);

  useEffect(() => {
    if (!healthChecked || updateCheckDisabled) return;

    const checkVersion = async () => {
      try {
        const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`);
        const data = await response.json();

        // Handle the case where there might not be any releases
        if (data.tag_name) {
          const latest = data.tag_name.replace(/^v/, '');
          setLatestVersion(latest);
          // Only show update if latest version is actually newer
          setUpdateAvailable(compareVersions(latest, APP_VERSION) > 0);

          // Store release information
          setReleaseInfo({
            title: data.name || data.tag_name,
            body: data.body || '',
            htmlUrl: data.html_url || `https://github.com/${owner}/${repo}/releases/latest`,
            publishedAt: data.published_at
          });
        } else {
          // No releases found, don't show update notification
          setUpdateAvailable(false);
          setLatestVersion(null);
          setReleaseInfo(null);
        }
      } catch (error) {
        console.error('Version check failed:', error);
        // On error, don't show update notification
        setUpdateAvailable(false);
        setLatestVersion(null);
        setReleaseInfo(null);
      }
    };

    checkVersion();
    const interval = setInterval(checkVersion, 5 * 60 * 1000); // Check every 5 minutes
    return () => clearInterval(interval);
  }, [owner, repo, healthChecked, updateCheckDisabled]);

  return { updateAvailable, latestVersion, currentVersion: APP_VERSION, releaseInfo, installMode, runningVersion, restartRequired };
};
