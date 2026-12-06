'use strict';

// Web Serial access for the warehouse scale. Only the app's own main window may
// use serial ports, and the person always picks the port in the app's own list:
// Electron asks via 'select-serial-port', we forward the list to the page and
// wait for its choice (or cancel after a timeout).

const CHOICE_TIMEOUT_MS = 60 * 1000;

function configureSerialPortAccess(session, options = {}) {
  const { isTrustedContents, sendPortList, setTimer = setTimeout, clearTimer = clearTimeout } = options;
  if (!session || typeof session.on !== 'function') throw new TypeError('SESSION_REQUIRED');
  if (typeof isTrustedContents !== 'function' || typeof sendPortList !== 'function') throw new TypeError('SERIAL_OPTIONS_REQUIRED');

  let pending = null; // { callback, portIds:Set, timer }

  const settle = (portId) => {
    if (!pending) return false;
    const { callback, portIds, timer } = pending;
    pending = null;
    clearTimer(timer);
    callback(portId && portIds.has(portId) ? portId : '');
    return true;
  };

  const isFileOrigin = (origin) => typeof origin === 'string' && origin.startsWith('file://');

  // Keep Electron's default (granted) for every other permission check; serial only for the app window.
  session.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    if (permission !== 'serial') return true;
    return Boolean(webContents) && isTrustedContents(webContents) && isFileOrigin(requestingOrigin);
  });

  session.setDevicePermissionHandler((details) => details?.deviceType === 'serial' && isFileOrigin(details.origin));

  session.on('select-serial-port', (event, portList, webContents, callback) => {
    event.preventDefault();
    settle(''); // a new request replaces an unanswered one
    if (!isTrustedContents(webContents)) { callback(''); return; }
    const ports = (Array.isArray(portList) ? portList : []).map((port) => ({
      portId: String(port.portId),
      portName: port.portName || port.displayName || String(port.portId),
      displayName: port.displayName || port.portName || '',
      vendorId: port.vendorId || null,
      productId: port.productId || null
    }));
    pending = {
      callback,
      portIds: new Set(ports.map((port) => port.portId)),
      timer: setTimer(() => settle(''), CHOICE_TIMEOUT_MS)
    };
    sendPortList(webContents, ports);
  });

  return {
    choosePort: (portId) => settle(typeof portId === 'string' ? portId : ''),
    hasPendingChoice: () => pending !== null
  };
}

module.exports = { configureSerialPortAccess, CHOICE_TIMEOUT_MS };
