import type { RuntimeSettings } from "../settings-schema.ts";
import type { ScreenContext } from "./screens/context-types.ts";
import { haptics } from "./tg.ts";

export type IconTone =
  "blue" | "purple" | "indigo" | "green" | "orange" | "teal" | "gray";

export type IconName =
  | "spark"
  | "prompt"
  | "tools"
  | "at"
  | "proactive"
  | "power"
  | "layers"
  | "image"
  | "chats"
  | "shield"
  | "scale"
  | "pulse"
  | "lock"
  | "alert";

const ICON_SVG: Record<IconName, string> = {
  spark: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.3L19 10.2l-5.1 1.9L12 17.4l-1.9-5.3L5 10.2l5.1-1.9L12 3z"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z"/></svg>`,
  prompt: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h12M4 18h8"/><path d="M17.5 14.5l2.5 2.5-4.5 4.5H13v-2.5l4.5-4.5z"/></svg>`,
  tools: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0 5.4 5.4l-8.4 8.4a2.1 2.1 0 1 1-3-3l8.4-8.4a4 4 0 0 0-2.4-2.4z"/><path d="M17 7l-1.5 1.5"/></svg>`,
  at: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/></svg>`,
  proactive: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M5.6 5.6a9 9 0 0 0 0 12.8"/><path d="M18.4 5.6a9 9 0 0 1 0 12.8"/></svg>`,
  power: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v9"/><path d="M6.4 6.6a8 8 0 1 0 11.2 0"/></svg>`,
  layers: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 4.5-9 4.5-9-4.5L12 3z"/><path d="M3 12l9 4.5 9-4.5"/><path d="M3 16.5L12 21l9-4.5"/></svg>`,
  image: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-4.5-4.5L7 20"/></svg>`,
  chats: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-12.5 7.5L3 20.5l1.5-5.3A8.5 8.5 0 1 1 21 11.5z"/></svg>`,
  shield: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.8-3 8.8-7 10-4-1.2-7-5.2-7-10V6l7-3z"/><path d="M9.5 12.2l1.8 1.8 3.6-3.8"/></svg>`,
  scale: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="M8 21h8"/><path d="M4 7h16"/><path d="M7 7l-3 7a3 3 0 0 0 6 0L7 7z"/><path d="M17 7l-3 7a3 3 0 0 0 6 0l-3-7z"/></svg>`,
  pulse: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l2.5-6 4.5 12 2.5-6H21"/></svg>`,
  lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/></svg>`,
  alert: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><circle cx="12" cy="16.5" r="0.6" fill="currentColor"/></svg>`,
};

export const CHEVRON_SVG = `<svg class="tg-chevron" viewBox="0 0 8 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 1.5L6.5 7l-5 5.5"/></svg>`;

const CHECKMARK_SVG = `<svg class="tg-checkmark" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10.5l4 4 8-8.5"/></svg>`;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

export function createIconSvg(name: IconName): HTMLElement {
  const span = el("span");
  span.innerHTML = ICON_SVG[name];
  return span.firstElementChild as HTMLElement;
}

function createIconBadge(name: IconName, tone: IconTone): HTMLElement {
  const badge = el("span", `tg-icon-badge tg-icon-badge--${tone}`);
  badge.setAttribute("aria-hidden", "true");
  badge.innerHTML = ICON_SVG[name];
  return badge;
}

export interface SectionOptions {
  header?: string | undefined;
  headerAction?: HTMLElement | undefined;
  footer?: string | undefined;
  errorFooter?: string | undefined;
  errorKeys?: readonly string[] | undefined;
  rows: readonly HTMLElement[];
}

export function createSection(options: SectionOptions): HTMLElement {
  const group = el("section", "tg-group");
  if (options.errorKeys && options.errorKeys.length > 0) {
    group.dataset.errorKeys = options.errorKeys.join(",");
    group.dataset.defaultFooter = options.footer ?? "";
  }

  if (options.header) {
    if (options.headerAction) {
      const headerRow = el("div", "tg-section-header tg-section-header--split");
      headerRow.append(
        el("h2", "tg-section-header-title", options.header),
        options.headerAction,
      );
      group.appendChild(headerRow);
    } else {
      group.appendChild(el("h2", "tg-section-header", options.header));
    }
  }

  const card = el("div", "tg-section");
  for (const row of options.rows) {
    card.appendChild(row);
  }
  group.appendChild(card);

  if (options.errorFooter) {
    group.appendChild(
      el(
        "p",
        "tg-section-footer tg-section-footer--error",
        options.errorFooter,
      ),
    );
  } else if (options.footer) {
    group.appendChild(el("p", "tg-section-footer", options.footer));
  }

  return group;
}

export type ValueTone = "default" | "ok" | "warn" | "destructive" | "accent";

export function createNavRow(options: {
  icon?: { name: IconName; tone: IconTone } | undefined;
  label: string;
  subtitle?: string | undefined;
  monospaceSubtitle?: boolean | undefined;
  value?: string | undefined;
  valueTone?: ValueTone | undefined;
  onClick: () => void;
}): HTMLButtonElement {
  const row = el(
    "button",
    `tg-row tg-row--interactive${options.icon ? " tg-row--has-icon" : ""}`,
  );
  row.type = "button";

  if (options.icon) {
    row.appendChild(createIconBadge(options.icon.name, options.icon.tone));
  }

  const main = el("div", "tg-row-main");
  main.appendChild(el("span", "tg-row-label", options.label));
  if (options.subtitle) {
    main.appendChild(
      el(
        "span",
        `tg-row-subtitle${options.monospaceSubtitle ? " tg-row-subtitle--mono" : ""}`,
        options.subtitle,
      ),
    );
  }
  row.appendChild(main);

  const trailing = el("div", "tg-row-trailing");
  if (options.value !== undefined) {
    const toneClass =
      options.valueTone && options.valueTone !== "default"
        ? ` tg-row-value--${options.valueTone}`
        : "";
    trailing.appendChild(el("span", `tg-row-value${toneClass}`, options.value));
  }
  trailing.insertAdjacentHTML("beforeend", CHEVRON_SVG);
  row.appendChild(trailing);

  row.addEventListener("click", () => {
    haptics.impactLight();
    options.onClick();
  });

  return row;
}

export function createToggleRow(options: {
  icon?: { name: IconName; tone: IconTone } | undefined;
  label: string;
  subtitle?: string | undefined;
  monospaceSubtitle?: boolean | undefined;
  checked: boolean;
  onChange: (checked: boolean) => void;
}): HTMLLabelElement {
  const row = el(
    "label",
    `tg-row tg-row--interactive${options.icon ? " tg-row--has-icon" : ""}`,
  );

  if (options.icon) {
    row.appendChild(createIconBadge(options.icon.name, options.icon.tone));
  }

  const main = el("div", "tg-row-main");
  main.appendChild(el("span", "tg-row-label", options.label));
  if (options.subtitle) {
    main.appendChild(
      el(
        "span",
        `tg-row-subtitle${options.monospaceSubtitle ? " tg-row-subtitle--mono" : ""}`,
        options.subtitle,
      ),
    );
  }
  row.appendChild(main);

  const input = el("input", "tg-switch-input");
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  input.checked = options.checked;
  input.addEventListener("change", () => {
    haptics.impactLight();
    options.onChange(input.checked);
  });

  const track = el("span", "tg-switch");
  track.setAttribute("aria-hidden", "true");

  row.appendChild(input);
  row.appendChild(track);
  return row;
}

export function createRadioRow(options: {
  label: string;
  subtitle?: string | undefined;
  monospaceSubtitle?: boolean | undefined;
  selected: boolean;
  onSelect: () => void;
}): HTMLButtonElement {
  const row = el("button", "tg-row tg-row--interactive");
  row.type = "button";
  row.setAttribute("role", "radio");
  row.setAttribute("aria-checked", String(options.selected));

  const main = el("div", "tg-row-main");
  main.appendChild(el("span", "tg-row-label", options.label));
  if (options.subtitle) {
    main.appendChild(
      el(
        "span",
        `tg-row-subtitle${options.monospaceSubtitle ? " tg-row-subtitle--mono" : ""}`,
        options.subtitle,
      ),
    );
  }
  row.appendChild(main);

  row.insertAdjacentHTML("beforeend", CHECKMARK_SVG);
  const check = row.lastElementChild;
  if (check && options.selected) {
    check.classList.add("tg-checkmark--visible");
  }

  row.addEventListener("click", () => {
    haptics.selection();
    options.onSelect();
  });

  return row;
}

export function createInputRow(options: {
  label?: string | undefined;
  subtitle?: string | undefined;
  fieldKey?: string | undefined;
  value: string;
  placeholder?: string | undefined;
  unit?: string | undefined;
  inputType?: "text" | "password" | "url" | undefined;
  inputMode?: "text" | "numeric" | "decimal" | "url" | undefined;
  monospace?: boolean | undefined;
  alignLeft?: boolean | undefined;
  error?: boolean | undefined;
  disabled?: boolean | undefined;
  onInput: (value: string) => void;
  onBlur?: (() => void) | undefined;
}): HTMLElement {
  const row = el("div", "tg-row");

  if (options.label) {
    const main = el("div", "tg-row-main");
    main.appendChild(el("span", "tg-row-label", options.label));
    if (options.subtitle) {
      main.appendChild(el("span", "tg-row-subtitle", options.subtitle));
    }
    row.appendChild(main);
  }

  const isNumeric =
    options.inputMode === "numeric" || options.inputMode === "decimal";
  const wrap = el(
    "div",
    isNumeric
      ? "tg-inline-input-wrap tg-inline-input-wrap--numeric"
      : "tg-inline-input-wrap",
  );
  const input = el(
    "input",
    `tg-inline-input${options.alignLeft ? " tg-inline-input--left" : ""}${options.monospace ? " tg-inline-input--mono" : ""}${options.error ? " tg-inline-input--error" : ""}`,
  );
  input.type = options.inputType ?? "text";
  if (options.fieldKey) {
    input.dataset.fieldKey = options.fieldKey;
  }
  input.value = options.value;
  if (options.placeholder) {
    input.placeholder = options.placeholder;
  }
  if (options.inputMode) {
    input.inputMode = options.inputMode;
  }
  if (options.disabled) {
    input.disabled = true;
  }
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;

  input.addEventListener("input", () => {
    options.onInput(input.value);
  });
  if (options.onBlur) {
    input.addEventListener("blur", () => {
      options.onBlur?.();
    });
  }

  wrap.appendChild(input);
  if (options.unit) {
    wrap.appendChild(el("span", "tg-input-unit", options.unit));
  }
  row.appendChild(wrap);
  return row;
}

export function createStepperRow(options: {
  label: string;
  subtitle?: string | undefined;
  value: number;
  min: number;
  max: number;
  step?: number | undefined;
  suffix?: string | undefined;
  onChange: (next: number) => void;
}): HTMLElement {
  const step = options.step ?? 1;
  const row = el("div", "tg-row");

  const main = el("div", "tg-row-main");
  main.appendChild(el("span", "tg-row-label", options.label));
  if (options.subtitle) {
    main.appendChild(el("span", "tg-row-subtitle", options.subtitle));
  }
  row.appendChild(main);

  const stepper = el("div", "tg-stepper");
  const minus = el("button", "tg-stepper-btn", "−");
  minus.type = "button";
  minus.setAttribute("aria-label", `Decrease ${options.label}`);
  minus.disabled = options.value <= options.min;

  const valLabel = el(
    "span",
    "tg-stepper-val",
    `${options.value}${options.suffix ?? ""}`,
  );

  const plus = el("button", "tg-stepper-btn", "+");
  plus.type = "button";
  plus.setAttribute("aria-label", `Increase ${options.label}`);
  plus.disabled = options.value >= options.max;

  minus.addEventListener("click", () => {
    const next = Math.max(options.min, options.value - step);
    if (next !== options.value) {
      haptics.selection();
      options.onChange(next);
    }
  });

  plus.addEventListener("click", () => {
    const next = Math.min(options.max, options.value + step);
    if (next !== options.value) {
      haptics.selection();
      options.onChange(next);
    }
  });

  stepper.append(minus, valLabel, plus);
  row.appendChild(stepper);
  return row;
}

export function createInfoRow(options: {
  label: string;
  value: string;
  monospace?: boolean | undefined;
  tone?: ValueTone | undefined;
  onCopy?: (() => void) | undefined;
}): HTMLElement {
  const row = options.onCopy
    ? (() => {
        const btn = el("button", "tg-row tg-row--interactive");
        btn.type = "button";
        return btn;
      })()
    : el("div", "tg-row");

  const main = el("div", "tg-row-main");
  main.appendChild(el("span", "tg-row-label", options.label));
  row.appendChild(main);

  const trailing = el("div", "tg-row-trailing");
  const toneClass =
    options.tone && options.tone !== "default"
      ? ` tg-row-value--${options.tone}`
      : "";
  trailing.appendChild(
    el(
      "span",
      `tg-row-value${options.monospace ? " tg-row-value--mono" : ""}${toneClass}`,
      options.value,
    ),
  );
  row.appendChild(trailing);

  if (options.onCopy) {
    row.addEventListener("click", () => {
      haptics.impactLight();
      options.onCopy?.();
    });
  }

  return row;
}

export function createActionRow(options: {
  label: string;
  tone: "accent" | "destructive";
  disabled?: boolean | undefined;
  onClick: () => void;
}): HTMLButtonElement {
  const row = el(
    "button",
    `tg-row tg-row--interactive tg-row--action tg-row--${options.tone}`,
    options.label,
  );
  row.type = "button";
  row.disabled = Boolean(options.disabled);
  row.addEventListener("click", () => {
    if (!row.disabled) {
      options.onClick();
    }
  });
  return row;
}

export function createChipRow<T>(options: {
  items: ReadonlyArray<{ label: string; value: T }>;
  selected: T;
  onSelect: (value: T) => void;
}): HTMLElement {
  const wrap = el("div", "tg-chip-row");
  for (const item of options.items) {
    const chip = el(
      "button",
      `tg-chip${item.value === options.selected ? " tg-chip--active" : ""}`,
      item.label,
    );
    chip.type = "button";
    chip.addEventListener("click", () => {
      haptics.selection();
      options.onSelect(item.value);
    });
    wrap.appendChild(chip);
  }
  return wrap;
}

export function openSheet(
  host: HTMLElement,
  opener: HTMLElement,
  title: string,
  render: (content: HTMLElement, dismiss: () => void) => void,
): void {
  const dialog = el("dialog", "tg-endpoint-dialog");
  dialog.setAttribute("aria-label", title);
  const sheet = el("div", "tg-endpoint-sheet");
  const heading = el("div", "tg-endpoint-sheet-title", title);
  const done = el("button", "tg-text-btn", "Done");
  done.type = "button";
  const dismiss = (): void => {
    dialog.close?.();
    host.replaceChildren();
    opener.focus?.({ preventScroll: true });
  };
  done.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dismiss();
  });
  heading.appendChild(done);
  sheet.appendChild(heading);
  render(sheet, dismiss);
  dialog.appendChild(sheet);
  host.replaceChildren(dialog);
  // A modal dialog keeps keyboard focus and interactions inside the sheet.
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    done.focus?.();
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
      } else if (event.key === "Tab") {
        const last = Array.from(
          dialog.querySelectorAll<HTMLElement>("button, input"),
        ).at(-1);
        if (last && event.target === (event.shiftKey ? done : last)) {
          event.preventDefault();
          (event.shiftKey ? last : done).focus();
        }
      }
    });
  }
}

export function parseIntOrNaN(raw: string): number {
  const cleaned = raw.replace(/[,\s]/g, "");
  return /^\d+$/.test(cleaned) ? Number(cleaned) : Number.NaN;
}

export function firstError(
  errors: Record<string, string>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    if (errors[key]) {
      return errors[key];
    }
  }
  return undefined;
}

export function createHeaderRefreshButton(
  loading: boolean,
  onClick: () => void,
  disabled = loading,
): HTMLButtonElement {
  const btn = el("button", "tg-text-btn", loading ? "Refreshing…" : "Refresh");
  btn.type = "button";
  btn.disabled = disabled;
  btn.addEventListener("click", () => {
    haptics.impactLight();
    onClick();
  });
  return btn;
}

export function createEmptyRow(
  text: string,
  subtitleClassName = "tg-row-subtitle",
): HTMLElement {
  const row = el("div", "tg-row tg-row--empty");
  row.appendChild(el("span", subtitleClassName, text));
  return row;
}

export function createSkeletonRows(count = 3): HTMLElement[] {
  return Array.from({ length: count }, () => {
    const row = el("div", "tg-row");
    const bar = el("div", "tg-skeleton-bar");
    bar.style.width = "65%";
    bar.style.height = "16px";
    row.appendChild(bar);
    return row;
  });
}

export function createRemovableListRow(
  label: string,
  onRemove: () => void,
  options?: {
    monospace?: boolean | undefined;
    removeAriaLabel?: string | undefined;
  },
): HTMLElement {
  const row = el("div", "tg-row tg-list-item-row");
  const main = el("div", "tg-row-main");
  main.appendChild(
    el(
      "span",
      options?.monospace ? "tg-row-label tg-row-label--mono" : "tg-row-label",
      label,
    ),
  );
  row.appendChild(main);

  const removeBtn = el(
    "button",
    "tg-text-btn tg-text-btn--destructive",
    "Remove",
  );
  removeBtn.type = "button";
  removeBtn.setAttribute(
    "aria-label",
    options?.removeAriaLabel ?? `Remove ${label}`,
  );
  removeBtn.addEventListener("click", () => {
    haptics.impactLight();
    onRemove();
  });
  row.appendChild(removeBtn);
  return row;
}

export function createAddRow(options: {
  value: string;
  placeholder: string;
  buttonLabel: string;
  ariaLabel?: string | undefined;
  inputMode?: "text" | "numeric" | "decimal" | undefined;
  monospace?: boolean | undefined;
  fieldKey?: string | undefined;
  error?: boolean | undefined;
  disabled?: boolean | undefined;
  disableSubmitWhenEmpty?: boolean | undefined;
  onInput: (value: string) => void;
  onSubmit: (value: string) => void;
}): {
  row: HTMLElement;
  input: HTMLInputElement;
  button: HTMLButtonElement;
} {
  const row = el("div", "tg-row tg-add-row");
  const input = el(
    "input",
    `tg-inline-input tg-inline-input--left${
      options.monospace === false ? "" : " tg-inline-input--mono"
    }${options.error ? " tg-inline-input--error" : ""}`,
  );
  input.type = "text";
  if (options.inputMode) {
    input.inputMode = options.inputMode;
  }
  input.placeholder = options.placeholder;
  input.value = options.value;
  input.disabled = Boolean(options.disabled);
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  if (options.ariaLabel) {
    input.setAttribute("aria-label", options.ariaLabel);
  }
  if (options.fieldKey) {
    input.dataset.fieldKey = options.fieldKey;
  }

  const button = el("button", "tg-primary-btn-sm", options.buttonLabel);
  button.type = "button";
  button.disabled =
    Boolean(options.disabled) ||
    (Boolean(options.disableSubmitWhenEmpty) &&
      options.value.trim().length === 0);

  input.addEventListener("input", () => {
    if (options.disableSubmitWhenEmpty) {
      button.disabled =
        Boolean(options.disabled) || input.value.trim().length === 0;
    }
    options.onInput(input.value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      options.onSubmit(input.value);
    }
  });
  button.addEventListener("click", () => {
    options.onSubmit(input.value);
  });

  row.append(input, button);
  return { row, input, button };
}

type NumericSettingKey = {
  [K in keyof RuntimeSettings]: RuntimeSettings[K] extends number ? K : never;
}[keyof RuntimeSettings];

export function createNumericSettingRow(
  ctx: ScreenContext,
  options: {
    label: string;
    subtitle?: string | undefined;
    key: NumericSettingKey;
    unit: string;
    onAfterChange?: ((val: number) => void) | undefined;
  },
): HTMLElement {
  const val = ctx.data.draft[options.key];
  return createInputRow({
    label: options.label,
    subtitle: options.subtitle,
    fieldKey: options.key,
    value: Number.isFinite(val) ? String(val) : "",
    unit: options.unit,
    inputMode: "numeric",
    error: Boolean(ctx.errors[options.key]),
    onInput: (raw) => {
      const next = parseIntOrNaN(raw);
      ctx.updateDraft(options.key, next);
      options.onAfterChange?.(next);
    },
    onBlur: ctx.flushSave,
  });
}
