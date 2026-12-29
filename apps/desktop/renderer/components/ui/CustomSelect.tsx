import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';
import './controls.css';

export interface CustomSelectOption {
  value: string;
  label: string;
  sublabel?: string;
  disabled?: boolean;
}

export interface CustomSelectProps {
  value: string;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  style?: React.CSSProperties;
  buttonStyle?: React.CSSProperties;
  menuStyle?: React.CSSProperties;
  minWidth?: string;
  width?: string;
  className?: string;
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  variant?: 'default' | 'pill';
  align?: 'left' | 'right';
  maxMenuWidth?: string;
  optionStyle?: React.CSSProperties;
  searchable?: boolean;
}

export const CustomSelect: React.FC<CustomSelectProps> = ({
  value,
  options,
  onChange,
  placeholder = 'Tanlang...',
  style,
  buttonStyle,
  menuStyle,
  minWidth = '0px',
  width,
  className,
  title,
  ariaLabel,
  disabled = false,
  size = 'md',
  variant = 'default',
  align = 'left',
  maxMenuWidth = '420px',
  optionStyle,
  searchable
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [coords, setCoords] = useState<{ top?: number; bottom?: number; left: number; minWidth: number; maxWidth: number }>({
    top: 0,
    left: 0,
    minWidth: 160,
    maxWidth: 420
  });

  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const selectedOption = options.find((o) => o.value === value);
  const displayLabel = selectedOption ? selectedOption.label : placeholder;
  const showSearch = searchable ?? options.length > 10;

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) =>
      o.label.toLowerCase().includes(q)
      || (o.sublabel ? o.sublabel.toLowerCase().includes(q) : false)
    );
  }, [options, query]);

  const updatePosition = () => {
    const el = buttonRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openUp = spaceBelow < 240 && spaceAbove > spaceBelow;
    const maxW = Math.min(window.innerWidth - 20, Number.parseInt(maxMenuWidth, 10) || 420);
    let left = align === 'right' ? Math.max(10, rect.right - Math.max(rect.width, 180)) : rect.left;
    if (left + Math.min(maxW, Math.max(rect.width, 180)) > window.innerWidth - 10) {
      left = Math.max(10, window.innerWidth - 10 - Math.max(rect.width, 180));
    }

    setCoords({
      top: openUp ? undefined : rect.bottom + 5,
      bottom: openUp ? window.innerHeight - rect.top + 5 : undefined,
      left,
      minWidth: Math.max(rect.width, 130),
      maxWidth: maxW
    });
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    if (showSearch) {
      setTimeout(() => searchInputRef.current?.focus(), 10);
    }
    const idx = options.findIndex((o) => o.value === value);
    setHighlightIdx(idx >= 0 ? idx : 0);
  }, [isOpen, value, options.length, showSearch]);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setIsOpen(false);
      setQuery('');
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
        setQuery('');
        buttonRef.current?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((prev) => Math.min(filteredOptions.length - 1, prev + 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((prev) => Math.max(0, prev - 1));
      } else if (e.key === 'Enter' && document.activeElement !== buttonRef.current) {
        const picked = filteredOptions[highlightIdx];
        if (picked && !picked.disabled) {
          e.preventDefault();
          onChange(picked.value);
          setIsOpen(false);
          setQuery('');
        }
      }
    };
    const handleScrollOrResize = () => updatePosition();

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [isOpen, filteredOptions, highlightIdx, onChange]);

  const btnClasses = [
    'ui-select-btn',
    size === 'sm' ? 'sm' : '',
    variant === 'pill' ? 'pill' : '',
    isOpen ? 'open' : ''
  ].filter(Boolean).join(' ');

  return (
    <div
      ref={containerRef}
      className={`ui-select-wrap custom-select-container ${className || ''}`}
      style={{
        minWidth: width ? undefined : minWidth,
        width: width || '100%',
        ...style
      }}
    >
      {/* Hidden native select preserves label association & test compatibility */}
      <select
        aria-label={ariaLabel || title}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        tabIndex={-1}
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
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} disabled={opt.disabled}>
            {opt.label}
          </option>
        ))}
      </select>

      <button
        ref={buttonRef}
        type="button"
        title={title}
        disabled={disabled}
        className={btnClasses}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        onClick={() => {
          if (disabled) return;
          setIsOpen((prev) => {
            if (prev) setQuery('');
            return !prev;
          });
        }}
        style={buttonStyle}
      >
        <span className={`ui-select-label ${!selectedOption ? 'placeholder' : ''}`}>
          {displayLabel}
        </span>
        <ChevronDown size={15} className={`ui-select-chevron ${isOpen ? 'open' : ''}`} />
      </button>

      {isOpen && createPortal(
        <div
          ref={menuRef}
          className="ui-popover-portal"
          role="listbox"
          style={{
            top: coords.top,
            bottom: coords.bottom,
            left: coords.left,
            minWidth: coords.minWidth,
            maxWidth: coords.maxWidth,
            ...menuStyle
          }}
        >
          {showSearch && (
            <div className="ui-select-search">
              <Search size={14} style={{ color: 'var(--text-muted, #94a3b8)', flexShrink: 0 }} />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setHighlightIdx(0);
                }}
                placeholder="Qidirish..."
              />
            </div>
          )}
          <div className="ui-select-list">
            {filteredOptions.length === 0 ? (
              <div className="ui-select-empty">Topilmadi</div>
            ) : (
              filteredOptions.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightIdx;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    className={`ui-select-option ${isSelected ? 'selected' : ''} ${isHighlighted ? 'highlighted' : ''}`}
                    style={optionStyle}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    onClick={() => {
                      if (opt.disabled) return;
                      onChange(opt.value);
                      setIsOpen(false);
                      setQuery('');
                    }}
                  >
                    <span className="ui-select-option-text">
                      <span className="ui-select-option-main">{opt.label}</span>
                      {opt.sublabel && <span className="ui-select-option-sub">{opt.sublabel}</span>}
                    </span>
                    {isSelected && <Check size={14} style={{ color: 'var(--primary, #047857)', flexShrink: 0 }} />}
                  </button>
                );
              })
            )}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
