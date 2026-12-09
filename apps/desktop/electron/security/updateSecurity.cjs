const TRUSTED_UPDATE_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'raw.githubusercontent.com',
  'release.novda.uz'
]);

function isAllowedUpdateUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && TRUSTED_UPDATE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function resolveAllowedRedirect(rawUrl, location) {
  let nextUrl;
  try {
    nextUrl = new URL(location, rawUrl).toString();
  } catch {
    return null;
  }
  return isAllowedUpdateUrl(nextUrl) ? nextUrl : null;
}

module.exports = { isAllowedUpdateUrl, resolveAllowedRedirect, TRUSTED_UPDATE_HOSTS };
