import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import './controls.css';

export interface CustomComboboxOption {
  value: string;
  label?: string;
  meta?: string;
}

export interface CustomComboboxProps {
  value: string;
  options: CustomComboboxOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  style?: React.CSSProperties;
  inputStyle?: React.CSSProperties;
  maxLength?: number;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  align?: 'left' | 'center';
}

/**
 * Editable text input with a custom portal-rendered suggestion dropdown.
 * Replaces native HTML <datalist> popups so styling matches light/dark theme cleanly.
 */
export const CustomCombobox: React.FC<CustomComboboxProps> = ({
  value,
  options,
  onChange,
  placeholder,
  className,
  style,
  inputStyle,
  maxLength,
  disabled = false,
  ariaLabel,
  title,
  align = 'left'
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [coords, setCoords] = useState<{ top?: number; bottom?: number; left: number; minWidth: number; maxWidth: number }>({
    top: 0,
    left: 0,
    minWidth: 140,
    maxWidth: 320
  });

  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    // If current value exactly matches an option, show all options so the user can switch easily.
    const exactMatch = options.some((o) => o.value.toLowerCase() === q);
    if (!q || exactMatch) return options;
    return options.filter((o) =>
      o.value.toLowerCase().includes(q)
      || (o.label ? o.label.toLowerCase().includes(q) : false)
    );
  }, [options, value]);

  const updatePosition = () => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < 200 && spaceAbove > spaceBelow;
    const maxW = Math.min(window.innerWidth - 20, 320);
    let left = rect.left;
    if (left + Math.max(rect.width, 150) > window.innerWidth - 10) {
      left = Math.max(10, window.innerWidth - 10 - Math.max(rect.width, 150));
    }
    setCoords({
      top: openUp ? undefined : rect.bottom + 4,
      bottom: openUp ? window.innerHeight - rect.top + 4 : undefined,
      left,
      minWidth: Math.max(rect.width, 140),
      maxWidth: maxW
    });
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    setHighlightIdx(-1);
  }, [isOpen, filtered.length]);

  useEffect(() => {
    if (!isOpen) return;
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setIsOpen(false);
    };
    const onScrollOrResize = () => updatePosition();
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [isOpen]);

  const showMenu = isOpen && !disabled && filtered.length > 0;

  return (
    <div
      ref={wrapRef}
      className={`ui-combo-wrap ${className || ''}`}
      style={{ width: '100%', ...style }}
    >
      <input
        ref={inputRef}
        type="text"
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={ariaLabel || title || placeholder}
        title={title}
        autoComplete="off"
        className={`ui-combo-input ${isOpen ? 'open' : ''}`}
        style={{
          paddingRight: options.length > 0 ? 28 : 10,
          textAlign: align,
          ...inputStyle
        }}
        onFocus={() => {
          if (!disabled && options.length > 0) setIsOpen(true);
        }}
        onClick={() => {
          if (!disabled && options.length > 0) setIsOpen(true);
        }}
        onChange={(e) => {
          onChange(e.target.value);
          if (options.length > 0) setIsOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setIsOpen(false);
          } else if (e.key === 'ArrowDown' && options.length > 0) {
            e.preventDefault();
            setIsOpen(true);
            setHighlightIdx((prev) => Math.min(filtered.length - 1, prev + 1));
          } else if (e.key === 'ArrowUp' && showMenu) {
            e.preventDefault();
            setHighlightIdx((prev) => Math.max(0, prev - 1));
          } else if (e.key === 'Enter' && showMenu && highlightIdx >= 0 && filtered[highlightIdx]) {
            e.preventDefault();
            onChange(filtered[highlightIdx].value);
            setIsOpen(false);
          }
        }}
      />
      {options.length > 0 && (
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          aria-label="Ro‘yxatni ochish"
          className="ui-combo-toggle"
          onMouseDown={(e) => {
            e.preventDefault();
            if (disabled) return;
            setIsOpen((prev) => !prev);
            inputRef.current?.focus();
          }}
        >
          <ChevronDown size={14} className={`ui-select-chevron ${showMenu ? 'open' : ''}`} />
        </button>
      )}

      {showMenu && createPortal(
        <div
          ref={menuRef}
          className="ui-popover-portal"
          role="listbox"
          style={{
            top: coords.top,
            bottom: coords.bottom,
            left: coords.left,
            minWidth: coords.minWidth,
            maxWidth: coords.maxWidth
          }}
        >
          <div className="ui-select-list">
            {filtered.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isHighlighted = idx === highlightIdx;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`ui-select-option ${isSelected ? 'selected' : ''} ${isHighlighted ? 'highlighted' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onChange(opt.value);
                    setIsOpen(false);
                    inputRef.current?.focus();
                  }}
                  onMouseEnter={() => setHighlightIdx(idx)}
                >
                  <span className="ui-select-option-main">{opt.label || opt.value}</span>
                  <span className="ui-combo-meta">
                    {opt.meta && <span>{opt.meta}</span>}
                    {isSelected && <Check size={13} style={{ color: 'var(--primary, #047857)', flexShrink: 0 }} />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
