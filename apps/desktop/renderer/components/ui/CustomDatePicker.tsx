import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Calendar, ChevronLeft, ChevronRight, X } from 'lucide-react';
import './controls.css';

const MONTHS_UZ = [
  'Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun',
  'Iyul', 'Avgust', 'Sentabr', 'Oktabr', 'Noyabr', 'Dekabr'
];

const WEEKDAYS_UZ = ['Du', 'Se', 'Ch', 'Pa', 'Ju', 'Sh', 'Ya'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toIso(year: number, monthIdx: number, day: number): string {
  return `${year}-${pad2(monthIdx + 1)}-${pad2(day)}`;
}

function parseIsoParts(iso: string): { year: number; monthIdx: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return null;
  const year = Number(m[1]);
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31) return null;
  return { year, monthIdx, day };
}

function formatDisplayUz(iso: string): string {
  const parts = parseIsoParts(iso);
  if (!parts) return '';
  return `${pad2(parts.day)}.${pad2(parts.monthIdx + 1)}.${parts.year}`;
}

function todayIsoTashkent(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
}

export interface CustomDatePickerProps {
  value: string;
  onChange: (isoDate: string) => void;
  placeholder?: string;
  className?: string;
  style?: React.CSSProperties;
  buttonStyle?: React.CSSProperties;
  size?: 'sm' | 'md';
  min?: string;
  max?: string;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  clearable?: boolean;
  ariaLabel?: string;
  title?: string;
}

export const CustomDatePicker: React.FC<CustomDatePickerProps> = ({
  value,
  onChange,
  placeholder = 'KK.OO.YYYY',
  className,
  style,
  buttonStyle,
  size = 'md',
  min,
  max,
  disabled = false,
  readOnly = false,
  required = false,
  clearable,
  ariaLabel,
  title
}) => {
  const todayIso = useMemo(() => todayIsoTashkent(), []);
  const initial = parseIsoParts(value) || parseIsoParts(todayIso) || { year: 2026, monthIdx: 0, day: 1 };

  const [isOpen, setIsOpen] = useState(false);
  const [viewYear, setViewYear] = useState(initial.year);
  const [viewMonth, setViewMonth] = useState(initial.monthIdx);
  const [coords, setCoords] = useState<{ top?: number; bottom?: number; left: number }>({ top: 0, left: 0 });

  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const canClear = clearable ?? (!required && Boolean(value));

  const updatePosition = () => {
    const el = buttonRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popH = 340;
    const popW = 284;
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < popH && spaceAbove > spaceBelow;
    let left = rect.left;
    if (left + popW > window.innerWidth - 10) {
      left = Math.max(10, window.innerWidth - popW - 10);
    }
    setCoords({
      top: openUp ? undefined : rect.bottom + 5,
      bottom: openUp ? window.innerHeight - rect.top + 5 : undefined,
      left
    });
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    const p = parseIsoParts(value) || parseIsoParts(todayIso);
    if (p) {
      setViewYear(p.year);
      setViewMonth(p.monthIdx);
    }
    updatePosition();
  }, [isOpen, value, todayIso]);

  useEffect(() => {
    if (!isOpen) return;
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef.current?.contains(target)) return;
      if (popRef.current?.contains(target)) return;
      setIsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
        buttonRef.current?.focus();
      }
    };
    const onMove = () => updatePosition();
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [isOpen]);

  const cells = useMemo(() => {
    const first = new Date(Date.UTC(viewYear, viewMonth, 1));
    // Monday-first weekday index (0=Mon .. 6=Sun)
    const startOffset = (first.getUTCDay() + 6) % 7;
    const daysInMonth = new Date(Date.UTC(viewYear, viewMonth + 1, 0)).getUTCDate();
    const prevMonthDays = new Date(Date.UTC(viewYear, viewMonth, 0)).getUTCDate();

    const list: Array<{ iso: string; day: number; other: boolean }> = [];
    for (let i = startOffset - 1; i >= 0; i -= 1) {
      const d = prevMonthDays - i;
      const pm = viewMonth === 0 ? 11 : viewMonth - 1;
      const py = viewMonth === 0 ? viewYear - 1 : viewYear;
      list.push({ iso: toIso(py, pm, d), day: d, other: true });
    }
    for (let d = 1; d <= daysInMonth; d += 1) {
      list.push({ iso: toIso(viewYear, viewMonth, d), day: d, other: false });
    }
    let nextDay = 1;
    while (list.length % 7 !== 0) {
      const nm = viewMonth === 11 ? 0 : viewMonth + 1;
      const ny = viewMonth === 11 ? viewYear + 1 : viewYear;
      list.push({ iso: toIso(ny, nm, nextDay), day: nextDay, other: true });
      nextDay += 1;
    }
    return list;
  }, [viewYear, viewMonth]);

  const shiftMonth = (delta: number) => {
    const d = new Date(Date.UTC(viewYear, viewMonth + delta, 1));
    setViewYear(d.getUTCFullYear());
    setViewMonth(d.getUTCMonth());
  };

  const display = formatDisplayUz(value);
  const btnClasses = [
    'ui-date-btn',
    size === 'sm' ? 'sm' : '',
    isOpen ? 'open' : ''
  ].filter(Boolean).join(' ');

  return (
    <div
      ref={containerRef}
      className={`ui-date-wrap ${className || ''}`}
      style={{ width: '100%', ...style }}
    >
      <input
        type="text"
        aria-label={ariaLabel || title || placeholder}
        value={value}
        readOnly={readOnly || disabled}
        disabled={false}
        tabIndex={-1}
        onChange={(e) => {
          if (!disabled && !readOnly) onChange(e.target.value);
        }}
        style={{
          position: 'absolute',
          width: '1px',
          height: '1px',
          padding: 0,
          margin: '-1px',
          overflow: 'hidden',
          clip: 'rect(0, 0, 0, 0)',
          whiteSpace: 'nowrap',
          border: 0,
          opacity: 0,
          pointerEvents: 'none'
        }}
      />
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled || readOnly}
        title={title}
        className={btnClasses}
        style={buttonStyle}
        onClick={() => !disabled && !readOnly && setIsOpen((prev) => !prev)}
      >
        <span className={`ui-date-label ${!display ? 'placeholder' : ''}`}>
          {display || placeholder}
        </span>
        <Calendar size={size === 'sm' ? 14 : 15} className="ui-date-icon" />
      </button>

      {isOpen && createPortal(
        <div
          ref={popRef}
          className="ui-popover-portal ui-cal"
          style={{ top: coords.top, bottom: coords.bottom, left: coords.left }}
        >
          <div className="ui-cal-head">
            <button type="button" className="ui-cal-nav-btn" onClick={() => shiftMonth(-1)} title="Oldingi oy">
              <ChevronLeft size={16} />
            </button>
            <div className="ui-cal-title">
              <span>{MONTHS_UZ[viewMonth]}</span>
              <span style={{ color: 'var(--text-secondary, #475569)' }}>{viewYear}</span>
            </div>
            <button type="button" className="ui-cal-nav-btn" onClick={() => shiftMonth(1)} title="Keyingi oy">
              <ChevronRight size={16} />
            </button>
          </div>

          <div className="ui-cal-weekdays">
            {WEEKDAYS_UZ.map((wd) => (
              <span key={wd}>{wd}</span>
            ))}
          </div>

          <div className="ui-cal-grid">
            {cells.map((cell) => {
              const isSelected = cell.iso === value;
              const isToday = cell.iso === todayIso;
              const isDisabled = Boolean((min && cell.iso < min) || (max && cell.iso > max));
              return (
                <button
                  key={cell.iso}
                  type="button"
                  disabled={isDisabled}
                  className={`ui-cal-day ${cell.other ? 'other' : ''} ${isToday ? 'today' : ''} ${isSelected ? 'selected' : ''}`}
                  onClick={() => {
                    onChange(cell.iso);
                    setIsOpen(false);
                  }}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>

          <div className="ui-cal-foot">
            <button
              type="button"
              className="ui-cal-foot-btn"
              onClick={() => {
                onChange(todayIso);
                setIsOpen(false);
              }}
            >
              Bugun ({formatDisplayUz(todayIso)})
            </button>
            {canClear && (
              <button
                type="button"
                className="ui-cal-foot-btn muted"
                onClick={() => {
                  onChange('');
                  setIsOpen(false);
                }}
              >
                <X size={12} style={{ verticalAlign: '-1px', marginRight: 2 }} />
                Tozalash
              </button>
            )}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
