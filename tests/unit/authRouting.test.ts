import { describe, expect, it } from 'vitest';
import {
  buildAuthUrl,
  buildWorkspaceExitAuthUrl,
  getAuthPathForMode,
  isAuthPathname,
  isDirectDemoLocation,
  parseAuthRouteFromLocation,
} from '../../src/lib/authRouting';

describe('authRouting', () => {
  it('recognizes direct live demo URLs and bypasses auth routes', () => {
    expect(isDirectDemoLocation('/live', '')).toBe(true);
    expect(isDirectDemoLocation('/live/', '')).toBe(true);
    expect(isDirectDemoLocation('/', '?demo=1')).toBe(true);
    expect(isDirectDemoLocation('/', '?demo=true')).toBe(true);
    expect(parseAuthRouteFromLocation('/live', '', '')).toBeNull();
    expect(parseAuthRouteFromLocation('/', '?demo=1', '#signup')).toBeNull();
    expect(parseAuthRouteFromLocation('/', '?demo=true', '#signup')).toBeNull();
  });

  it('parses dedicated /signup, /login, and /reset routes cleanly', () => {
    expect(parseAuthRouteFromLocation('/signup', '', '')).toBe('signup');
    expect(parseAuthRouteFromLocation('/signup/', '', '')).toBe('signup');
    expect(parseAuthRouteFromLocation('/register', '', '')).toBe('signup');
    expect(parseAuthRouteFromLocation('/login', '', '')).toBe('login');
    expect(parseAuthRouteFromLocation('/signin', '', '')).toBe('login');
    expect(parseAuthRouteFromLocation('/reset', '', '')).toBe('reset');
    expect(parseAuthRouteFromLocation('/reset-password', '', '')).toBe('reset');
    expect(parseAuthRouteFromLocation('/', '', '')).toBeNull();
  });

  it('supports legacy hash links and invite links', () => {
    expect(parseAuthRouteFromLocation('/', '', '#signup')).toBe('signup');
    expect(parseAuthRouteFromLocation('/', '', '#login')).toBe('login');
    expect(parseAuthRouteFromLocation('/', '', '#reset')).toBe('reset');
    expect(parseAuthRouteFromLocation('/', '?invite=KST-1234', '')).toBe('signup');
    expect(parseAuthRouteFromLocation('/', '?platformInvite=KSTA-9999', '')).toBe('signup');
  });

  it('builds clean separate auth URLs and preserves invite query params without demo=1', () => {
    expect(getAuthPathForMode('signup')).toBe('/signup');
    expect(getAuthPathForMode('login')).toBe('/login');
    expect(getAuthPathForMode('reset')).toBe('/reset');

    expect(buildAuthUrl('signup', '?demo=1')).toBe('/signup');
    expect(buildAuthUrl('signup', '?invite=KST-AB12')).toBe('/signup?invite=KST-AB12');
    expect(buildAuthUrl('login', '')).toBe('/login');
    expect(buildAuthUrl('reset', '')).toBe('/reset');
  });

  it('exits auth path back to root workspace cleanly', () => {
    expect(isAuthPathname('/signup')).toBe(true);
    expect(isAuthPathname('/login')).toBe(true);
    expect(isAuthPathname('/reset')).toBe(true);
    expect(isAuthPathname('/live')).toBe(false);

    expect(buildWorkspaceExitAuthUrl('/signup', '')).toBe('/');
    expect(buildWorkspaceExitAuthUrl('/login', '')).toBe('/');
    expect(buildWorkspaceExitAuthUrl('/live', '')).toBe('/');
    expect(buildWorkspaceExitAuthUrl('/live', '?demo=1')).toBe('/');
    expect(buildWorkspaceExitAuthUrl('/dashboard', '?demo=true')).toBe('/');
    expect(buildWorkspaceExitAuthUrl('/', '?demo=1&invite=KST-AB12')).toBe('/?invite=KST-AB12');
    expect(buildWorkspaceExitAuthUrl('/reset-password', '?foo=bar')).toBe('/?foo=bar');
    expect(buildWorkspaceExitAuthUrl('/', '?billing=success')).toBe('/?billing=success');
  });
});
