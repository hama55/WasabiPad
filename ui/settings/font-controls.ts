import { formatFontFamily } from "../shared/format";
import { promptFields } from "../shared/prompt";
import {
  FONT_FAMILIES,
  isValidFontSize,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
} from "./font-spec";

export * from "./font-spec";

export async function promptFontFamily(current: string): Promise<string | null> {
  const options = FONT_FAMILIES.map((value) => ({ label: formatFontFamily(value), value }));
  if (!options.some((option) => option.value === current)) {
    options.unshift({ label: formatFontFamily(current), value: current });
  }
  const result = await promptFields("フォント", [{ label: "フォント", value: current, options }]);
  return result?.[0].trim() || null;
}

export async function promptFontSize(current: number): Promise<number | null> {
  const result = await promptFields("フォントサイズ", [
    { label: `サイズ (${MIN_FONT_SIZE}〜${MAX_FONT_SIZE}px)`, value: String(current) },
  ]);
  const size = Number(result?.[0]);
  return isValidFontSize(size) ? size : null;
}
