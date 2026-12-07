import { useCallback, useEffect, useRef, useState } from 'react';
import { getElectronApi } from '../../../store/runtimeMode';
import {
  createStabilityTracker, createWeighingGate, parseScaleLine, splitScaleFrames,
  type ScaleReading
} from './scaleParser';

// Minimal Web Serial typing (Chromium inside Electron); not part of the TS DOM lib.
interface SerialPortInfo { usbVendorId?: number; usbProductId?: number }
interface WebSerialPort {
  open(options: { baudRate: number; dataBits?: 7 | 8; stopBits?: 1 | 2; parity?: 'none' | 'even' | 'odd' }): Promise<void>;
  close(): Promise<void>;
  getInfo(): SerialPortInfo;
  readable: ReadableStream<Uint8Array> | null;
}
interface WebSerial {
  requestPort(): Promise<WebSerialPort>;
  getPorts(): Promise<WebSerialPort[]>;
}

export interface ScaleSettings {
  baudRate: number;
  dataBits: 7 | 8;
  parity: 'none' | 'even' | 'odd';
  reversedEquals: boolean;
  autoConnect: boolean;
  lastPort: SerialPortInfo | null;
}

export interface PortChoice { portId: string; portName: string; displayName: string }

export type ScaleStatus = 'unsupported' | 'idle' | 'choosing' | 'connecting' | 'connected' | 'error';

const STORAGE_KEY = 'novda.warehouse.scale.v1';
export const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400];
const DEFAULT_SETTINGS: ScaleSettings = { baudRate: 9600, dataBits: 8, parity: 'none', reversedEquals: false, autoConnect: true, lastPort: null };

export function loadScaleSettings(): ScaleSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return {
      baudRate: BAUD_RATES.includes(saved.baudRate) ? saved.baudRate : DEFAULT_SETTINGS.baudRate,
      dataBits: saved.dataBits === 7 ? 7 : 8,
      parity: ['none', 'even', 'odd'].includes(saved.parity) ? saved.parity : 'none',
      reversedEquals: saved.reversedEquals === true,
      autoConnect: saved.autoConnect !== false,
      lastPort: saved.lastPort && typeof saved.lastPort === 'object' ? saved.lastPort : null
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveScaleSettings(settings: ScaleSettings) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

function getSerial(): WebSerial | null {
  const serial = (navigator as any)?.serial;
  return serial && typeof serial.requestPort === 'function' ? serial as WebSerial : null;
}

const samePort = (a: SerialPortInfo | null, b: SerialPortInfo) =>
  Boolean(a && a.usbVendorId !== undefined && a.usbVendorId === b.usbVendorId && a.usbProductId === b.usbProductId);

/**
 * Reads a serial scale. `onOffer` receives grams when a roll's weight has settled
 * and the scale was emptied since the last save (see createWeighingGate).
 */
export function useScale(onOffer: (grams: number) => void) {
  const [settings, setSettings] = useState<ScaleSettings>(() => loadScaleSettings());
  const [status, setStatus] = useState<ScaleStatus>(() => (getSerial() ? 'idle' : 'unsupported'));
  const [reading, setReading] = useState<ScaleReading | null>(null);
  const [settled, setSettled] = useState(false);
  const [error, setError] = useState('');
  const [ports, setPorts] = useState<PortChoice[]>([]);

  const portRef = useRef<WebSerialPort | null>(null);
  const readerRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  const trackerRef = useRef(createStabilityTracker());
  const gateRef = useRef(createWeighingGate());
  const offerRef = useRef(onOffer);
  const settingsRef = useRef(settings);
  offerRef.current = onOffer;
  settingsRef.current = settings;

  const updateSettings = useCallback((patch: Partial<ScaleSettings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch };
      saveScaleSettings(next);
      return next;
    });
  }, []);

  const handleFrame = useCallback((frame: string) => {
    const parsed = parseScaleLine(frame, { reversedEquals: settingsRef.current.reversedEquals });
    if (!parsed) return;
    const now = Date.now();
    const settledWeight = trackerRef.current.push(parsed, now);
    setReading(parsed);
    setSettled(Boolean(settledWeight));
    const offer = gateRef.current.offer(settledWeight, parsed);
    if (offer !== null) offerRef.current(offer);
  }, []);

  const disconnect = useCallback(async () => {
    const reader = readerRef.current;
    readerRef.current = null;
    try { await reader?.cancel(); } catch { /* already closed */ }
    try { reader?.releaseLock(); } catch { /* already released */ }
    const port = portRef.current;
    portRef.current = null;
    try { await port?.close(); } catch { /* already closed */ }
    setReading(null);
    setSettled(false);
    setStatus(getSerial() ? 'idle' : 'unsupported');
  }, []);

  const readLoop = useCallback(async (port: WebSerialPort) => {
    const decoder = new TextDecoder('ascii');
    let buffer = '';
    while (portRef.current === port && port.readable) {
      const reader = port.readable.getReader();
      readerRef.current = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { frames, rest } = splitScaleFrames(buffer, { reversedEquals: settingsRef.current.reversedEquals });
          buffer = rest;
          frames.forEach(handleFrame);
        }
      } catch (cause) {
        if (portRef.current === port) {
          setError(`Tarozi bilan aloqa uzildi: ${cause instanceof Error ? cause.message : String(cause)}`);
          setStatus('error');
        }
      } finally {
        try { reader.releaseLock(); } catch { /* released */ }
      }
      if (readerRef.current === reader) break;
    }
  }, [handleFrame]);

  const openPort = useCallback(async (port: WebSerialPort) => {
    setStatus('connecting');
    setError('');
    const current = settingsRef.current;
    await port.open({ baudRate: current.baudRate, dataBits: current.dataBits, stopBits: 1, parity: current.parity });
    portRef.current = port;
    trackerRef.current.reset();
    updateSettings({ lastPort: port.getInfo() });
    setStatus('connected');
    void readLoop(port);
  }, [readLoop, updateSettings]);

  const connect = useCallback(async () => {
    const serial = getSerial();
    if (!serial) { setStatus('unsupported'); return; }
    await disconnect();
    setStatus('choosing');
    try {
      // Electron forwards the port list to onSerialPortList; requestPort resolves once one is chosen.
      const port = await serial.requestPort();
      await openPort(port);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setStatus('idle');
      if (!/No port selected|NotFoundError|cancel/i.test(message)) setError(`Tarozi ulanmadi: ${message}`);
    } finally {
      setPorts([]);
    }
  }, [disconnect, openPort]);

  const choosePort = useCallback((portId: string) => {
    const api = getElectronApi() as any;
    void api?.chooseSerialPort?.(portId);
    setPorts([]);
  }, []);

  const markSaved = useCallback(() => { gateRef.current.markSaved(); }, []);

  // The port list Electron sends while requestPort() is waiting.
  useEffect(() => {
    const api = getElectronApi() as any;
    if (!api?.onSerialPortList) return undefined;
    return api.onSerialPortList((list: PortChoice[]) => setPorts(Array.isArray(list) ? list : []));
  }, []);

  // Reconnect to the last used scale when the page opens.
  useEffect(() => {
    const serial = getSerial();
    if (!serial || !settingsRef.current.autoConnect || !settingsRef.current.lastPort) return undefined;
    let cancelled = false;
    void serial.getPorts().then(async (granted) => {
      const port = granted.find((candidate) => samePort(settingsRef.current.lastPort, candidate.getInfo()));
      if (!port || cancelled) return;
      try { await openPort(port); } catch (cause) {
        setStatus('idle');
        setError(`Tarozi ulanmadi: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [openPort]);

  useEffect(() => () => { void disconnect(); }, [disconnect]);

  return {
    status, reading, settled, error, ports, settings,
    connect, disconnect, choosePort, markSaved, updateSettings,
    armed: () => gateRef.current.isArmed()
  };
}
