/** A signed-in device's user agent in a few words, and the icon its row shows. */
import { describe, expect, it } from 'vitest';
import { deviceWords } from './devices.ts';

describe('deviceWords', () => {
  it('names the browser and the system it runs on', () => {
    expect(deviceWords('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')).toEqual({ name: 'Chrome on Windows', icon: 'monitor' });
    expect(deviceWords('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0')).toEqual({ name: 'Edge on Windows', icon: 'monitor' });
    expect(deviceWords('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0')).toEqual({ name: 'Firefox on Mac', icon: 'monitor' });
    expect(deviceWords('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15')).toEqual({ name: 'Safari on Mac', icon: 'monitor' });
    expect(deviceWords('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')).toEqual({ name: 'Chrome on Linux', icon: 'monitor' });
    expect(deviceWords('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36')).toEqual({ name: 'Chrome on Windows', icon: 'monitor' });
    expect(deviceWords('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')).toEqual({ name: 'Chrome on ChromeOS', icon: 'monitor' });
  });

  it('shows phones as phones', () => {
    expect(deviceWords('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1')).toEqual({ name: 'Safari on iPhone', icon: 'phone' });
    expect(deviceWords('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1')).toEqual({ name: 'Chrome on iPhone', icon: 'phone' });
    expect(deviceWords('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36')).toEqual({ name: 'Chrome on Android', icon: 'phone' });
    expect(deviceWords('Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36')).toEqual({ name: 'Samsung Internet on Android', icon: 'phone' });
    expect(deviceWords('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1')).toEqual({ name: 'Safari on iPad', icon: 'phone' });
  });

  it('knows the fnloom app, the command line, and says plainly when it can’t tell', () => {
    expect(deviceWords('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) fnloom/0.15.0 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36')).toEqual({ name: 'The fnloom app on Windows', icon: 'monitor' });
    expect(deviceWords('node')).toEqual({ name: 'The command line', icon: 'code' });
    expect(deviceWords('undici')).toEqual({ name: 'The command line', icon: 'code' });
    expect(deviceWords('unknown')).toEqual({ name: 'An unknown device', icon: 'monitor' });
    expect(deviceWords('')).toEqual({ name: 'An unknown device', icon: 'monitor' });
    expect(deviceWords('curl/8.9.1')).toEqual({ name: 'curl/8.9.1', icon: 'monitor' });
  });
});
