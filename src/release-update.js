const repository = 'konnyoung/kscreen';
const latestRelease = `https://api.github.com/repos/${repository}/releases/latest`;
const stableVersion = /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:\+[\w.-]+)?$/i;

export function newerRelease(release, currentVersion) {
  if (release?.draft || release?.prerelease || typeof release?.tag_name !== 'string') return null;
  const candidate = release.tag_name.match(stableVersion)?.slice(1).map(Number);
  const current = currentVersion.match(stableVersion)?.slice(1).map(Number);
  if (!candidate || !current) return null;
  const difference = candidate.findIndex((part, index) => part !== current[index]);
  if (difference < 0 || candidate[difference] < current[difference]) return null;
  return {
    version: candidate.join('.'),
    url: `https://github.com/${repository}/releases/tag/${encodeURIComponent(release.tag_name)}`
  };
}

export async function checkForRelease(currentVersion) {
  try {
    const response = await fetch(latestRelease, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(5000)
    });
    return response.ok ? newerRelease(await response.json(), currentVersion) : null;
  } catch {
    return null;
  }
}
