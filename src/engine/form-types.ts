/// What the calls for making and changing form fields take and return.
///
/// Geometry is in page space, as everywhere (see types.ts): PDF points from
/// the top-left corner of the page as shown, y down, after rotation.
import type { Rect, Rgb } from "./types";

/** Every kind of field a form can have. */
export type FieldType = "text" | "checkbox" | "radio" | "combo" | "list" | "button" | "signature";

/** How a number is punctuated: 1,234.56 / 1234.56 / 1.234,56 / 1234,56 / 1'234.56 */
export type NumberSeparators = "comma-dot" | "plain-dot" | "dot-comma" | "plain-comma" | "apostrophe-dot";

/** How a field shows what was typed into it. The value stored stays as typed. */
export type FieldFormat =
  | { kind: "none" }
  | {
      kind: "number";
      decimals: number;
      separators: NumberSeparators;
      /** Such as "$" or " kg"; empty for none. */
      currency: string;
      /** Whether the currency goes in front of the number. */
      currencyFirst: boolean;
      /** Negative numbers: with a minus sign, in red, in brackets, or in red and in brackets. */
      negative: "minus" | "red" | "brackets" | "red-brackets";
    }
  | { kind: "percent"; decimals: number; separators: NumberSeparators }
  /** A pattern in Acrobat's letters, such as "yyyy-mm-dd", "d mmm yyyy" or "mm/dd/yy". */
  | { kind: "date"; pattern: string }
  /** Such as "HH:MM", "h:MM tt" or "HH:MM:ss". */
  | { kind: "time"; pattern: string }
  /** US ZIP code, ZIP+4, phone number, social security number. */
  | { kind: "special"; what: "zip" | "zip4" | "phone" | "ssn" }
  /** A script this editor did not write and does not run. It is kept in the file as it is. */
  | { kind: "custom"; script: string };

/** What a field accepts. */
export type FieldValidation =
  | { kind: "none" }
  /** A number within limits; null for no limit on that side. */
  | { kind: "range"; min: number | null; max: number | null }
  | { kind: "custom"; script: string };

/** How a field's value is worked out from other fields. */
export type FieldCalculation =
  | { kind: "none" }
  /** One operation over the named fields: sum, product, average, least, greatest. */
  | { kind: "simple"; op: "SUM" | "PRD" | "AVG" | "MIN" | "MAX"; fields: string[] }
  /**
   * Arithmetic over field names, as Acrobat's "simplified field notation":
   * + - * / and brackets, numbers, and field names (a name with characters
   * other than letters, digits and _ is written with a backslash before each,
   * as in Acrobat). Such as "(Price * Quantity) * (1 + TaxRate)".
   */
  | { kind: "formula"; formula: string }
  | { kind: "custom"; script: string };

/** One choice of a drop-down or list. */
export interface FieldOption {
  /** What the reader sees. */
  label: string;
  /** What is stored and exported; the label when they are the same. */
  value: string;
}

/** Everything about a field that can be set. Parts that do not apply to its type are ignored when set and absent when read. */
export interface FieldProps {
  /** The full name, with dots between the levels of a hierarchy, such as "address.city". */
  name: string;
  /** Shown when the pointer rests on the field, and read out by screen readers. */
  tooltip: string;
  required: boolean;
  readOnly: boolean;
  /** Shown and printed; hidden; shown but not printed; printed but not shown. */
  visibility: "visible" | "hidden" | "no-print" | "print-only";
  /** Where the field is on its page. */
  bounds: Rect;
  /** Quarter turns of the field's contents: 0, 90, 180 or 270 degrees. */
  rotation: 0 | 90 | 180 | 270;

  /** Null for no border. */
  borderColor: Rgb | null;
  /** In points; 0 for none. */
  borderWidth: number;
  borderStyle: "solid" | "dashed" | "beveled" | "inset" | "underline";
  /** Null for a see-through field. */
  fillColor: Rgb | null;
  textFont: "sans" | "serif" | "mono";
  /** In points; 0 for a size chosen to fit the field. */
  textSize: number;
  textColor: Rgb;

  // Text fields
  align?: "left" | "center" | "right";
  /** What the field holds before it is filled in, and after the form is reset. */
  defaultValue?: string;
  multiline?: boolean;
  password?: boolean;
  /** 0 for no limit. */
  maxLength?: number;
  /** Spread the characters evenly over `maxLength` boxes. */
  comb?: boolean;
  /** Let text longer than the field scroll. */
  scroll?: boolean;
  format?: FieldFormat;
  validation?: FieldValidation;
  calculation?: FieldCalculation;

  // Drop-downs and lists
  options?: FieldOption[];
  /** For a drop-down: whether other text can be typed. */
  editable?: boolean;
  /** For a list: whether several choices can be made. */
  multiSelect?: boolean;
  sort?: boolean;

  // Check boxes and radio buttons
  /** The mark drawn when it is on. */
  checkStyle?: "check" | "circle" | "cross" | "diamond" | "square" | "star";
  /** What is stored when it is on; radio buttons of one name are told apart by this. */
  exportValue?: string;
  checkedByDefault?: boolean;

  // Buttons
  caption?: string;
  /** What pressing the button does. */
  action?: { kind: "none" } | { kind: "reset" } | { kind: "print" } | { kind: "uri"; uri: string } | { kind: "page"; page: number } | { kind: "custom"; script: string };
}

/** A field on a page, as listed for editing. */
export interface FormField extends FieldProps {
  /** The widget's number, as getFields gives it. */
  id: number;
  type: FieldType;
  /** Its place in the page's tab order, from 0. */
  tabIndex: number;
  value: string;
  /** For check boxes and radio buttons: whether this one is on. */
  on: boolean;
}

/** A field in the list of all the document's fields. */
export interface FieldSummary {
  page: number;
  id: number;
  name: string;
  type: FieldType;
  tabIndex: number;
  /** Whether its value is worked out from other fields. */
  calculated: boolean;
}

/** What goes into a new field. Anything left out takes the usual value for the type. */
export interface NewField {
  type: FieldType;
  bounds: Rect;
  /** A name is made up (Text1, Check Box2, …) when none is given. A radio button given the name of others joins them. */
  props?: Partial<Omit<FieldProps, "bounds">>;
}

/** A place on a page that looks as though a field belongs there. */
export interface FieldProposal extends NewField {
  /** From 0 to 1: how sure the finder is. */
  confidence: number;
  /** What it went by, in a few words, such as "a line after the words Date of birth". */
  why: string;
}

/** How the tab key moves through a page's fields. */
export type TabOrder = "rows" | "columns" | "manual";

export type FormDataFormat = "fdf" | "xfdf" | "csv" | "json" | "txt";

/** What filling a form in from a file did. */
export interface FormImportResult {
  /** Fields given a value. */
  set: number;
  /** What was left out and why, in words for the user. */
  skipped: string[];
}

/** A value a field would not take: the caller shows `message` and keeps the field's old value. */
export const INVALID_VALUE = "INVALID_VALUE:";
