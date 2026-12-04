/**
 * Number inputs must never change their value by themselves: the browser
 * steps them on the mouse wheel and on ArrowUp/ArrowDown, so scrolling a
 * table or moving between cells silently altered quantities and rates.
 *
 * Installed once for the whole window:
 * - the wheel over a focused number input no longer steps it; the wheel
 *   scrolls the surrounding table or page instead, and focus (with any
 *   unsaved draft) stays where it is;
 * - ArrowUp/ArrowDown no longer step a number input. Only the browser's
 *   default is cancelled, so components that use these keys to move between
 *   cells keep working.
 */

const LINE_HEIGHT_PX = 16;

const isNumberInput = (element: EventTarget | null): element is HTMLInputElement =>
  typeof HTMLInputElement !== 'undefined' && element instanceof HTMLInputElement && element.type === 'number';

function canScroll(element: Element, deltaX: number, deltaY: number): boolean {
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  if (!style) return false;
  const scrollsY = /(auto|scroll|overlay)/.test(style.overflowY) && element.scrollHeight > element.clientHeight;
  const scrollsX = /(auto|scroll|overlay)/.test(style.overflowX) && element.scrollWidth > element.clientWidth;
  return (deltaY !== 0 && scrollsY) || (deltaX !== 0 && scrollsX);
}

function scrollContainerOf(input: HTMLInputElement, deltaX: number, deltaY: number): Element | null {
  for (let element = input.parentElement; element; element = element.parentElement) {
    if (canScroll(element, deltaX, deltaY)) return element;
  }
  return input.ownerDocument.scrollingElement;
}

export function installNumberInputGuard(target: Window = window): () => void {
  const onWheel = (event: WheelEvent) => {
    const input = event.target;
    // An unfocused number input is not stepped by the wheel; leave it alone.
    if (!isNumberInput(input) || input !== input.ownerDocument.activeElement) return;
    event.preventDefault();
    const scroller = scrollContainerOf(input, event.deltaX, event.deltaY);
    if (!scroller || typeof scroller.scrollBy !== 'function') return;
    const scale = event.deltaMode === 1 ? LINE_HEIGHT_PX
      : event.deltaMode === 2 ? scroller.clientHeight || target.innerHeight : 1;
    scroller.scrollBy({ left: event.deltaX * scale, top: event.deltaY * scale });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && isNumberInput(event.target)) event.preventDefault();
  };

  // Not passive: cancelling the wheel's default is what stops the stepping.
  target.addEventListener('wheel', onWheel, { capture: true, passive: false });
  target.addEventListener('keydown', onKeyDown, { capture: true });
  return () => {
    target.removeEventListener('wheel', onWheel, { capture: true });
    target.removeEventListener('keydown', onKeyDown, { capture: true });
  };
}
