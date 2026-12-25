import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HapticButton } from '../../src/web/components/Haptic.tsx';
import {
  type ChangeEventLike,
  type ClickEventLike,
  createSwitchOverlayHandlers,
  isHapticsEnabled,
  isIosDevice,
  setHapticsEnabled,
  shouldUseIosSwitchHaptic,
  supportsVibrate,
  triggerHaptic,
} from '../../src/web/lib/haptics.ts';
import { SettingsView } from '../../src/web/views/Settings.tsx';

function fakeEvent(): ClickEventLike & ChangeEventLike & { stopped: boolean; prevented: boolean } {
  const ev = {
    stopped: false,
    prevented: false,
    stopPropagation() {
      ev.stopped = true;
    },
    preventDefault() {
      ev.prevented = true;
    },
  };
  return ev;
}

/**
 * Minimal DOM shim for running real Preact `render()` in Node while emulating real Safari's
 * reflected boolean `HTMLInputElement.prototype.switch` property (`'switch' in input === true`).
 *
 * Preact's `setProperty` assigns `dom[name] = value` whenever `name in dom` is true. On real
 * Safari 17.4+ / iOS 18+, passing `switch=""` evaluates `input.switch = ""` -> `false` and strips
 * the `switch` attribute; Chromium/jsdom/happy-dom do not expose `HTMLInputElement.prototype.switch`,
 * which hid the bug. Defining that reflected accessor here makes the test fail on the regression.
 */
class MiniEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  target: MiniNode | null = null;
  currentTarget: MiniNode | null = null;
  defaultPrevented = false;
  propagationStopped = false;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
    this.cancelable = init?.cancelable ?? false;
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }
}

type MiniListener = (e: MiniEvent) => void;

class MiniNode {
  readonly nodeType: number;
  parentNode: MiniElement | null = null;
  childNodes: MiniNode[] = [];
  readonly ownerDocument: MiniDocument;
  private readonly listeners = new Map<string, Set<MiniListener>>();

  constructor(nodeType: number, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  addEventListener(type: string, listener: MiniListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: MiniListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: MiniEvent): boolean {
    if (!event.target) event.target = this;
    let cursor: MiniNode | null = this;
    while (cursor) {
      event.currentTarget = cursor;
      const set = cursor.listeners.get(event.type);
      if (set) {
        for (const fn of [...set]) {
          fn.call(cursor, event);
        }
      }
      if (!event.bubbles || event.propagationStopped) break;
      cursor = cursor.parentNode;
    }
    return !event.defaultPrevented;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(data: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.data = data;
  }
}

interface MiniStyle {
  cssText: string;
  setProperty(k: string, v: string): void;
  [key: string]: string | ((k: string, v: string) => void);
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly localName: string;
  private readonly attrs = new Map<string, string>();
  readonly style: MiniStyle;

  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.localName = tagName.toLowerCase();
    this.tagName = tagName.toUpperCase();
    const styleObj: MiniStyle = {
      cssText: '',
      setProperty(k: string, v: string) {
        styleObj[k] = v;
      },
    };
    this.style = styleObj;
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  set id(val: string) {
    this.setAttribute('id', val);
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }

  set className(val: string) {
    this.setAttribute('class', val);
  }

  get tabIndex(): number {
    const raw = this.attrs.get('tabindex');
    return raw === undefined ? 0 : Number(raw);
  }

  set tabIndex(val: number) {
    this.setAttribute('tabindex', String(val));
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), String(value));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name.toLowerCase());
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const key = name.toLowerCase();
    const next = force !== undefined ? Boolean(force) : !this.attrs.has(key);
    if (next) this.attrs.set(key, '');
    else this.attrs.delete(key);
    return next;
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as MiniElement;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this as unknown as MiniElement;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (predicate(child)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  findById(id: string): MiniElement | null {
    return this.findAll((el) => el.getAttribute('id') === id)[0] ?? null;
  }
}

class MiniInputElement extends MiniElement {
  checked = false;
  disabled = false;
  value = '';
  declare switch: boolean;

  constructor(ownerDocument: MiniDocument) {
    super('input', ownerDocument);
  }

  get type(): string {
    return this.getAttribute('type') ?? 'text';
  }

  set type(val: string) {
    this.setAttribute('type', val);
  }

  /** Simulates native checkbox/switch activation: flips checked -> dispatches click -> dispatches change. */
  click(): MiniEvent {
    const ev = new MiniEvent('click', { bubbles: true, cancelable: true });
    if (this.disabled) return ev;
    const isToggle = this.type === 'checkbox';
    const prevChecked = this.checked;
    if (isToggle) this.checked = !prevChecked;
    this.dispatchEvent(ev);
    if (isToggle) {
      if (ev.defaultPrevented) {
        this.checked = prevChecked;
      } else {
        this.dispatchEvent(new MiniEvent('change', { bubbles: true }));
      }
    }
    return ev;
  }
}

class MiniLabelElement extends MiniElement {
  constructor(ownerDocument: MiniDocument) {
    super('label', ownerDocument);
  }

  get htmlFor(): string {
    return this.getAttribute('for') ?? '';
  }

  set htmlFor(val: string) {
    this.setAttribute('for', val);
  }

  /** Simulates a trusted tap on `<label>`: dispatches click, then triggers associated input if not prevented. */
  click(): MiniEvent {
    const ev = new MiniEvent('click', { bubbles: true, cancelable: true });
    this.dispatchEvent(ev);
    if (!ev.defaultPrevented) {
      const targetId = this.htmlFor;
      const control = targetId
        ? this.ownerDocument.body.findById(targetId)
        : (this.findAll((el) => el instanceof MiniInputElement)[0] ?? null);
      if (control instanceof MiniInputElement) {
        control.click();
      }
    }
    return ev;
  }
}

class MiniButtonElement extends MiniElement {
  disabled = false;
  form: { requestSubmit: () => void } | null = null;

  constructor(ownerDocument: MiniDocument) {
    super('button', ownerDocument);
  }

  get type(): string {
    return this.getAttribute('type') ?? 'submit';
  }

  set type(val: string) {
    this.setAttribute('type', val);
  }

  click(): MiniEvent {
    const ev = new MiniEvent('click', { bubbles: true, cancelable: true });
    if (this.disabled) return ev;
    this.dispatchEvent(ev);
    return ev;
  }
}

class MiniDocument {
  readonly body: MiniElement;

  constructor() {
    this.body = new MiniElement('body', this);
  }

  createElement(tag: string): MiniElement {
    const lower = tag.toLowerCase();
    if (lower === 'input') return new MiniInputElement(this);
    if (lower === 'label') return new MiniLabelElement(this);
    if (lower === 'button') return new MiniButtonElement(this);
    return new MiniElement(lower, this);
  }

  createElementNS(_ns: string, tag: string): MiniElement {
    return this.createElement(tag);
  }

  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }
}

/**
 * Installs a Safari-emulating global DOM (with reflected boolean `HTMLInputElement.prototype.switch`)
 * and returns a fresh container + cleanup callback.
 */
function setupSafariDom() {
  const doc = new MiniDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  // Emulate Safari 17.4+ / iOS 18+ reflected boolean `switch` IDL property on HTMLInputElement.prototype.
  Object.defineProperty(MiniInputElement.prototype, 'switch', {
    configurable: true,
    enumerable: true,
    get(this: MiniInputElement) {
      return this.hasAttribute('switch');
    },
    set(this: MiniInputElement, v: unknown) {
      this.toggleAttribute('switch', Boolean(v));
    },
  });

  vi.stubGlobal('document', doc);
  vi.stubGlobal('HTMLInputElement', MiniInputElement);

  return {
    doc,
    container,
    cleanup() {
      render(null, container as unknown as Element);
      Reflect.deleteProperty(MiniInputElement.prototype, 'switch');
      vi.unstubAllGlobals();
    },
  };
}

afterEach(() => {
  setHapticsEnabled(true);
});

describe('haptics helper', () => {
  it('is a safe no-op when navigator.vibrate is absent or undefined', () => {
    expect(supportsVibrate(undefined)).toBe(false);
    expect(supportsVibrate({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe(false);
    expect(triggerHaptic(10, undefined)).toBe(false);
    expect(triggerHaptic(10, { userAgent: 'Mozilla/5.0 (Macintosh)' })).toBe(false);
  });

  it('calls navigator.vibrate on Android when enabled and skips when disabled', () => {
    const vibrate = vi.fn(() => true);
    const androidNav = {
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/130.0',
      vibrate,
    };

    expect(supportsVibrate(androidNav)).toBe(true);
    expect(shouldUseIosSwitchHaptic(androidNav)).toBe(false);
    expect(triggerHaptic(12, androidNav)).toBe(true);
    expect(vibrate).toHaveBeenCalledTimes(1);
    expect(vibrate).toHaveBeenCalledWith(12);

    setHapticsEnabled(false);
    expect(isHapticsEnabled()).toBe(false);
    expect(triggerHaptic(12, androidNav)).toBe(false);
    expect(vibrate).toHaveBeenCalledTimes(1);
  });

  it('detects iOS Safari, standalone PWA, and iPadOS desktop UAs, and selects native switch only when enabled', () => {
    const iphoneSafari = {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1',
    };
    const iphoneStandalonePwa = {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
    };
    const ipadDesktopUa = {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    };
    const ipadWithoutPlatform = {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      maxTouchPoints: 5,
    };
    const macDesktop = {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      maxTouchPoints: 0,
    };

    expect(isIosDevice(iphoneSafari)).toBe(true);
    expect(isIosDevice(iphoneStandalonePwa)).toBe(true);
    expect(isIosDevice(ipadDesktopUa)).toBe(true);
    expect(isIosDevice(ipadWithoutPlatform)).toBe(true);
    expect(isIosDevice(macDesktop)).toBe(false);

    expect(supportsVibrate(iphoneSafari)).toBe(false);
    expect(supportsVibrate(iphoneStandalonePwa)).toBe(false);

    expect(shouldUseIosSwitchHaptic(iphoneSafari)).toBe(true);
    expect(shouldUseIosSwitchHaptic(iphoneStandalonePwa)).toBe(true);
    expect(shouldUseIosSwitchHaptic(ipadDesktopUa)).toBe(true);
    expect(shouldUseIosSwitchHaptic(macDesktop)).toBe(false);

    setHapticsEnabled(false);
    expect(shouldUseIosSwitchHaptic(iphoneSafari)).toBe(false);
  });

  it('switch overlay invokes the button handler once on input change without preventing default label->input toggle', () => {
    const onActivate = vi.fn();
    const handlers = createSwitchOverlayHandlers(onActivate, () => false);

    // 1. User taps the transparent <label> covering the button.
    const labelEv = fakeEvent();
    handlers.onLabelClick(labelEv);
    // Must NOT preventDefault so WebKit toggles <input type="checkbox" switch> and plays the tick.
    expect(labelEv.prevented).toBe(false);
    expect(labelEv.stopped).toBe(true);
    // Action has not run yet — waits for the switch toggle to complete first.
    expect(onActivate).not.toHaveBeenCalled();

    // 2. Browser dispatches synthetic click on the associated <input>.
    const inputClickEv = fakeEvent();
    handlers.onInputClick(inputClickEv);
    expect(inputClickEv.prevented).toBe(false);
    expect(inputClickEv.stopped).toBe(true);
    expect(onActivate).not.toHaveBeenCalled();

    // 3. After WebKit toggles the switch & triggers the haptic, `change` runs the action once.
    const changeEv = fakeEvent();
    handlers.onInputChange(changeEv);
    expect(changeEv.stopped).toBe(true);
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it('switch overlay suppresses activation and prevents toggle when disabled', () => {
    const onActivate = vi.fn();
    const handlers = createSwitchOverlayHandlers(onActivate, () => true);

    const labelEv = fakeEvent();
    handlers.onLabelClick(labelEv);
    expect(labelEv.prevented).toBe(true);
    expect(labelEv.stopped).toBe(true);
    expect(onActivate).not.toHaveBeenCalled();

    const inputClickEv = fakeEvent();
    handlers.onInputClick(inputClickEv);
    expect(inputClickEv.prevented).toBe(true);
    expect(inputClickEv.stopped).toBe(true);

    const changeEv = fakeEvent();
    handlers.onInputChange(changeEv);
    expect(onActivate).not.toHaveBeenCalled();
  });
});

describe('Safari reflected boolean `switch` regression tests (Preact render)', () => {
  it('reproduces the Preact `switch=""` Safari bug when switch is passed as an empty string', () => {
    const env = setupSafariDom();
    try {
      // Control check: verify our Safari shim actually catches the broken `switch: ''` pattern.
      render(
        h('input', { type: 'checkbox', ...({ switch: '' } as Record<string, unknown>) }),
        env.container as unknown as Element,
      );
      const input = env.container.findAll((el) => el instanceof MiniInputElement)[0] as MiniInputElement;
      expect('switch' in input).toBe(true);
      expect(input.hasAttribute('switch')).toBe(false);
      expect(input.switch).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it('HapticButton renders `<input type="checkbox" switch>` with the `switch` attribute set in Safari, toggles checked on label tap, and calls onClick once', () => {
    const env = setupSafariDom();
    try {
      const checkedWhenActivated: boolean[] = [];
      let inputRef: MiniInputElement | null = null;
      const onClick = vi.fn(() => {
        checkedWhenActivated.push(Boolean(inputRef?.checked));
      });

      render(h(HapticButton, { forceIosSwitch: true, onClick }, 'Car'), env.container as unknown as Element);

      const inputs = env.container.findAll((el) => el instanceof MiniInputElement) as MiniInputElement[];
      const labels = env.container.findAll((el) => el instanceof MiniLabelElement) as MiniLabelElement[];
      expect(inputs).toHaveLength(1);
      expect(labels).toHaveLength(1);

      const input = inputs[0] as MiniInputElement;
      const label = labels[0] as MiniLabelElement;
      inputRef = input;

      // Primary Safari regression check: `switch` attribute MUST be present even with reflected boolean property.
      expect(input.type).toBe('checkbox');
      expect(input.hasAttribute('switch')).toBe(true);
      expect(input.getAttribute('switch')).toBe('');
      expect(input.switch).toBe(true);
      expect(input.hasAttribute('name')).toBe(false);
      expect(label.htmlFor).toBe(input.id);
      expect(input.id).not.toBe('');
      expect(input.checked).toBe(false);

      // First tap on <label>: must NOT preventDefault, toggles input.checked, calls onClick once AFTER toggle.
      const firstEv = label.click();
      expect(firstEv.defaultPrevented).toBe(false);
      expect(input.checked).toBe(true);
      expect(onClick).toHaveBeenCalledTimes(1);
      expect(checkedWhenActivated).toEqual([true]);

      // Second tap on <label>: toggles back to false, calls onClick once more.
      const secondEv = label.click();
      expect(secondEv.defaultPrevented).toBe(false);
      expect(input.checked).toBe(false);
      expect(onClick).toHaveBeenCalledTimes(2);
      expect(checkedWhenActivated).toEqual([true, false]);
    } finally {
      env.cleanup();
    }
  });

  it('HapticButton disabled path renders no switch overlay and does not fire onClick', () => {
    const env = setupSafariDom();
    try {
      const onClick = vi.fn();
      render(
        h(HapticButton, { forceIosSwitch: true, disabled: true, onClick }, 'Save'),
        env.container as unknown as Element,
      );

      expect(env.container.findAll((el) => el instanceof MiniInputElement)).toHaveLength(0);
      expect(env.container.findAll((el) => el instanceof MiniLabelElement)).toHaveLength(0);

      const button = env.container.findAll((el) => el instanceof MiniButtonElement)[0] as MiniButtonElement;
      expect(button.disabled).toBe(true);
      button.click();
      expect(onClick).not.toHaveBeenCalled();
    } finally {
      env.cleanup();
    }
  });

  it('HapticButton toggles input.checked before onClick even if onClick unmounts the button', () => {
    const env = setupSafariDom();
    try {
      let observedChecked = false;
      const onClick = vi.fn(() => {
        observedChecked = input.checked;
        // Simulate sheet dismissal / route navigation unmounting the button inside onClick.
        render(null, env.container as unknown as Element);
      });

      render(h(HapticButton, { forceIosSwitch: true, onClick }, 'Done'), env.container as unknown as Element);

      const input = env.container.findAll((el) => el instanceof MiniInputElement)[0] as MiniInputElement;
      const label = env.container.findAll((el) => el instanceof MiniLabelElement)[0] as MiniLabelElement;

      const ev = label.click();
      expect(ev.defaultPrevented).toBe(false);
      expect(input.checked).toBe(true);
      expect(observedChecked).toBe(true);
      expect(onClick).toHaveBeenCalledTimes(1);
    } finally {
      env.cleanup();
    }
  });

  it('SettingsView renders its Haptics toggle with the `switch` attribute set under Safari', () => {
    const env = setupSafariDom();
    try {
      render(
        h(SettingsView, {
          authStatus: {
            authenticated: true,
            setupRequired: false,
            canAddPasskey: false,
            appName: 'Vroom',
            appShortName: 'Vroom',
            locale: 'en-GB',
            timeZone: 'Europe/Madrid',
          },
          tesla: null,
          onTeslaChange: async () => {},
          onLogout: () => {},
        }),
        env.container as unknown as Element,
      );

      const switches = env.container.findAll(
        (el) => el instanceof MiniInputElement && el.className.split(/\s+/).includes('ios-switch'),
      ) as MiniInputElement[];
      // 8 notification type toggles + quiet hours + 2 quiet-hours bypasses + Haptics = 12 native switches
      expect(switches).toHaveLength(12);

      for (const sw of switches) {
        expect(sw.type).toBe('checkbox');
        expect(sw.hasAttribute('switch')).toBe(true);
        expect(sw.getAttribute('switch')).toBe('');
        expect(sw.switch).toBe(true);
      }
    } finally {
      env.cleanup();
    }
  });
});
