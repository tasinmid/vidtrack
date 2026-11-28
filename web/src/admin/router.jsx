import { createContext, useContext, useEffect, useState } from 'react';

// Tiny path router for /admin/... URLs.
export function navigate(to, { replace = false } = {}) {
  if (to === location.pathname + location.search) return;
  history[replace ? 'replaceState' : 'pushState']({}, '', to);
  dispatchEvent(new Event('vt-route'));
  if (!replace) window.scrollTo(0, 0);
}

export function useLocation() {
  const read = () => ({ path: location.pathname, query: new URLSearchParams(location.search) });
  const [loc, setLoc] = useState(read);
  useEffect(() => {
    const on = () => setLoc(read());
    addEventListener('popstate', on);
    addEventListener('vt-route', on);
    return () => { removeEventListener('popstate', on); removeEventListener('vt-route', on); };
  }, []);
  return loc;
}

export function Link({ to, children, onClick, ...rest }) {
  return (
    <a href={to} {...rest} onClick={(e) => {
      onClick?.(e);
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      navigate(to);
    }}>{children}</a>
  );
}

// The video whose stats are being viewed; pages read it from here.
export const VideoCtx = createContext(null);
export const useVideo = () => useContext(VideoCtx);
export const vpath = (video, rest = '') => `/admin/v/${video.id}${rest}`;
export const shareUrl = (video) => `${location.origin}/w/${video.slug}`;
