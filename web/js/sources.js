// Knows which sites we support, what their "home" is and what counts as
// a piece of content that the whole room should follow.

export const SITES = {
  youtube: {
    label: 'YouTube',
    home: 'https://www.youtube.com/',
    color: '#ff0033',
    blurb: 'Videos, live streams, trailers',
  },
  ytmusic: {
    label: 'YouTube Music',
    home: 'https://music.youtube.com/',
    color: '#ff0033',
    blurb: 'Listen together',
  },
  netflix: {
    label: 'Netflix',
    home: 'https://www.netflix.com/browse',
    color: '#e50914',
    blurb: 'With your own Netflix account',
  },
  web: {
    label: 'Web link',
    home: null,
    color: '#7c5cff',
    blurb: 'Any page with a video',
  },
};

/** Which site a URL belongs to. */
export function classify(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  if (host === 'music.youtube.com') return 'ytmusic';
  if (host === 'netflix.com' || host.endsWith('.netflix.com')) return 'netflix';
  if (host === 'youtube.com' || host === 'youtu.be' || host.endsWith('.youtube.com')) return 'youtube';
  return 'web';
}

/**
 * A stable key for "the same piece of content", or null when the URL is just
 * browsing (home, search, a profile page).
 */
export function contentKey(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const kind = classify(url);
  if (kind === 'youtube' || kind === 'ytmusic') {
    let id = u.searchParams.get('v');
    if (!id && u.hostname === 'youtu.be') id = u.pathname.slice(1);
    if (!id) {
      const m = u.pathname.match(/^\/(shorts|live|embed)\/([\w-]{6,})/);
      if (m) id = m[2];
    }
    return id ? `${kind}:${id}` : null;
  }
  if (kind === 'netflix') {
    const id = netflixId(url);
    return id ? `netflix:${id}` : null;
  }
  return `web:${u.origin}${u.pathname}${u.search}`;
}

/** The URL we share with the room (drops tracking noise and timestamps). */
export function canonicalUrl(url) {
  const kind = classify(url);
  const key = contentKey(url);
  if (!key) return url;
  const id = key.split(':').slice(1).join(':');
  if (kind === 'youtube') return `https://www.youtube.com/watch?v=${id}`;
  if (kind === 'netflix') return `https://www.netflix.com/watch/${id}`;
  if (kind === 'ytmusic') {
    const list = new URL(url).searchParams.get('list');
    return `https://music.youtube.com/watch?v=${id}${list ? `&list=${encodeURIComponent(list)}` : ''}`;
  }
  return url;
}

export function sourceKey(source) {
  if (!source) return null;
  if (source.kind === 'library') return `library:${source.mediaId}`;
  return contentKey(source.url) || `browse:${source.kind}`;
}

/** The title id in a Netflix watch link (netflix.com/watch/81234567). */
export function netflixId(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)netflix\.com$/.test(u.hostname)) return null;
    return u.pathname.match(/^\/watch\/(\d+)/)?.[1] || null;
  } catch {
    return null;
  }
}
