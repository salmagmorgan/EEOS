/* Notice when a newer EEOS has been published. The app's main script name changes with every build
   (/assets/index-<hash>.js), so compare it with the one in the latest page. A phone's home-screen app
   has no reload button and resumes old copies, so this is how people get updates there. */
import { useEffect, useState } from 'react';

const scriptOf = (html: string) => html.match(/<script[^>]+type="module"[^>]+src="([^"]*\/assets\/index-[^"]+\.js)"/)?.[1] ?? html.match(/src="([^"]*\/assets\/index-[^"]+\.js)"/)?.[1] ?? null;
const current = () => {
  const el = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]');
  return el ? new URL(el.src, location.href).pathname : null;
};

export function useNewVersion(): boolean {
  const [outdated, setOutdated] = useState(false);
  useEffect(() => {
    const mine = current();
    if (!mine) return; // development server: nothing to compare
    let stopped = false;
    const check = async () => {
      if (document.hidden || stopped) return;
      try {
        const res = await fetch('/?v=' + Date.now(), { cache: 'no-store', headers: { Accept: 'text/html' } });
        const latest = res.ok ? scriptOf(await res.text()) : null;
        if (!stopped && latest && new URL(latest, location.href).pathname !== mine) setOutdated(true);
      } catch { /* offline: try again later */ }
    };
    check();
    const id = setInterval(check, 5 * 60_000);
    const onShow = () => { if (!document.hidden) check(); };
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener('focus', onShow);
    window.addEventListener('pageshow', onShow);
    return () => { stopped = true; clearInterval(id); document.removeEventListener('visibilitychange', onShow); window.removeEventListener('focus', onShow); window.removeEventListener('pageshow', onShow); };
  }, []);
  return outdated;
}

/** Reload the newest version (bypassing anything the phone kept). */
export function updateNow(): void {
  const url = new URL(location.href);
  url.searchParams.set('updated', String(Date.now()));
  location.replace(url.toString());
}
