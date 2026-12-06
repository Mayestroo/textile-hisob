import { describe, expect, it, vi } from 'vitest';

const { configureSerialPortAccess } = require('../serialPortAccess.cjs');

function fakeSession() {
  const handlers: Record<string, any> = {};
  return {
    handlers,
    on: (name: string, fn: any) => { handlers[name] = fn; },
    setPermissionCheckHandler: (fn: any) => { handlers.check = fn; },
    setDevicePermissionHandler: (fn: any) => { handlers.device = fn; }
  };
}

describe('serial port access for the scale', () => {
  const app = { id: 'main' };
  const other = { id: 'print-window' };

  function setup() {
    const session = fakeSession();
    const sendPortList = vi.fn();
    const access = configureSerialPortAccess(session, {
      isTrustedContents: (wc: any) => wc === app,
      sendPortList,
      setTimer: () => 1,
      clearTimer: () => {}
    });
    return { session, sendPortList, access };
  }

  it('grants serial only to the app window on the file origin and keeps other permission defaults', () => {
    const { session } = setup();
    expect(session.handlers.check(app, 'serial', 'file:///')).toBe(true);
    expect(session.handlers.check(other, 'serial', 'file:///')).toBe(false);
    expect(session.handlers.check(app, 'serial', 'https://evil.test')).toBe(false);
    expect(session.handlers.check(app, 'clipboard-sanitized-write', 'file:///')).toBe(true);
    expect(session.handlers.device({ deviceType: 'serial', origin: 'file://' })).toBe(true);
    expect(session.handlers.device({ deviceType: 'hid', origin: 'file://' })).toBe(false);
    expect(session.handlers.device({ deviceType: 'serial', origin: 'https://evil.test' })).toBe(false);
  });

  it('lets the person pick a port from the list and refuses unknown port ids', () => {
    const { session, sendPortList, access } = setup();
    const callback = vi.fn();
    const event = { preventDefault: vi.fn() };
    session.handlers['select-serial-port'](event, [{ portId: 'p1', portName: 'COM3', displayName: 'USB-SERIAL CH340' }], app, callback);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(sendPortList).toHaveBeenCalledWith(app, [expect.objectContaining({ portId: 'p1', portName: 'COM3' })]);
    expect(access.choosePort('p1')).toBe(true);
    expect(callback).toHaveBeenCalledWith('p1');
    expect(access.choosePort('p1')).toBe(false);

    const second = vi.fn();
    session.handlers['select-serial-port'](event, [{ portId: 'p1', portName: 'COM3' }], app, second);
    access.choosePort('not-in-list');
    expect(second).toHaveBeenCalledWith('');
  });

  it('cancels a port request from any other window', () => {
    const { session, sendPortList } = setup();
    const callback = vi.fn();
    session.handlers['select-serial-port']({ preventDefault: () => {} }, [{ portId: 'p1' }], other, callback);
    expect(callback).toHaveBeenCalledWith('');
    expect(sendPortList).not.toHaveBeenCalled();
  });
});
