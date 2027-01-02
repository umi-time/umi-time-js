// -----------------------------------------------------------------------------
// Imports from core
// -----------------------------------------------------------------------------

import type { ApproximateValue } from "./core/types/ApproximateValue";
import { UmiTimeError, ParseError } from "./core/utils/errors";

// -----------------------------------------------------------------------------
// Imports from solar
// -----------------------------------------------------------------------------

import { getSolarDeclination } from "./solar/core/declination";
import { getEquationOfTime } from "./solar/core/equationOfTime";
import { getSolarPosition } from "./solar/core/solarPosition";
import { getSunriseUT, getSunsetUT, UTToDate } from "./solar/core/solarEvents";

function localSegment(utc: Date, longitude: number, total: number) {
  // Scale milliseconds by the segment count. Each segment then spans
  // exactly msPerDay units, even when 360 / total is a recurring decimal.
  const msPerUmi = 240_000;
  const msPerDay = 360 * msPerUmi;
  const unitsPerUmi = msPerUmi * total;
  const utcUnits = (utc.getTime() % msPerDay) * total;

  // Keep the fractional part separate so a tiny longitude shift survives
  // addition to a much larger UTC time. Exact boundaries round-trip to zero.
  if (Math.abs(longitude) * unitsPerUmi > Number.MAX_SAFE_INTEGER) {
    longitude %= 360;
  }
  const shift = Math.round(longitude * unitsPerUmi);
  const residual = longitude - shift / unitsPerUmi;
  const local = utcUnits + (shift % (360 * unitsPerUmi));
  let index = Math.floor(local / msPerDay);
  let refinement = (local - index * msPerDay) / unitsPerUmi + residual;
  if (refinement < 0) {
    index--;
    const width = 360 / total;
    // Even if addition rounds up, the previous segment excludes its end.
    refinement = Math.min(width + refinement, width * (1 - Number.EPSILON / 2));
  }

  return { index: ((index % total) + total) % total, refinement };
}

/**
 * Represents a moment in Umi-Time.
 *
 * Umi-Time divides a day into 360 "umis", with each umi containing
 * 240 seconds. An instance stores an exact UTC timestamp together
 * with approximate geographic coordinates that may be used for
 * solar calculations and local solar segmentation.
 */
export class UmiTime {
  readonly utc: Date;
  readonly latitude: ApproximateValue;
  readonly longitude: ApproximateValue;

  /**
   * Creates a new UmiTime instance.
   *
   * @param utc - UTC timestamp represented by this instance.
   * @param latitude - Approximate latitude in degrees.
   * @param longitude - Approximate longitude in degrees.
   */
  constructor(
    utc: Date,
    latitude: ApproximateValue = { value: 0, uncertainty: 90 },
    longitude: ApproximateValue = { value: 0, uncertainty: 180 },
  ) {
    this.utc = utc;
    this.latitude = latitude;
    this.longitude = longitude;
  }

  // ---------------------------------------------------------------------------
  // Derived Umi-time values (from UTC)
  // ---------------------------------------------------------------------------

  /**
   * UTC year component.
   */
  get year(): number {
    return this.utc.getUTCFullYear();
  }

  /**
   * UTC month component (1-12).
   */
  get month(): number {
    return this.utc.getUTCMonth() + 1;
  }

  /**
   * UTC day of month component (1-31).
   */
  get day(): number {
    return this.utc.getUTCDate();
  }

  /**
   * Umi-Time umi value (0-359).
   *
   * One umi corresponds to four UTC minutes.
   */
  get umi(): number {
    const hours = this.utc.getUTCHours();
    const minutes = this.utc.getUTCMinutes();
    return hours * 15 + Math.floor(minutes / 4);
  }

  /**
   * Second within the current umi (0-239).
   */
  get second(): number {
    const minutes = this.utc.getUTCMinutes();
    const seconds = this.utc.getUTCSeconds();
    return (minutes % 4) * 60 + seconds; // 0–239
  }

  /**
   * Millisecond component of the UTC timestamp.
   */
  get millisecond(): number {
    return this.utc.getUTCMilliseconds();
  }

  // ---------------------------------------------------------------------------
  // Immutability helpers
  // ---------------------------------------------------------------------------

  /**
   * Returns a new instance with a different UTC timestamp.
   *
   * @param utc - New UTC timestamp.
   * @returns New UmiTime instance.
   */
  withUTC(utc: Date): UmiTime {
    return new UmiTime(utc, this.latitude, this.longitude);
  }

  /**
   * Returns a new instance with a different latitude.
   *
   * @param value - Latitude in degrees.
   * @param uncertainty - Latitude uncertainty in degrees.
   * @returns New UmiTime instance.
   */
  withLatitude(value: number, uncertainty: number = 0): UmiTime {
    return new UmiTime(this.utc, { value, uncertainty }, this.longitude);
  }

  /**
   * Returns a new instance with a different longitude.
   *
   * @param value - Longitude in degrees.
   * @param uncertainty - Longitude uncertainty in degrees.
   * @returns New UmiTime instance.
   */
  withLongitude(value: number, uncertainty: number = 0): UmiTime {
    return new UmiTime(this.utc, this.latitude, { value, uncertainty });
  }

  // ---------------------------------------------------------------------------
  // Segment helpers (best‑estimate, not stored)
  // ---------------------------------------------------------------------------

  /**
   * Calculates which segment of a circular partition contains
   * the UTC time (including milliseconds) shifted by longitude.
   *
   * @param total - Number of equal segments.
   * @returns Zero-based segment index.
   */
  segmentIndex(total: number): number {
    return localSegment(this.utc, this.longitude.value, total).index;
  }

  /**
   * Calculates the fractional offset within the same longitude-adjusted segment.
   *
   * @param total - Number of equal segments.
   * @returns Distance from the start of the segment in degrees.
   */
  segmentRefinement(total: number): number {
    return localSegment(this.utc, this.longitude.value, total).refinement;
  }

  // ---------------------------------------------------------------------------
  // Formatting
  // ---------------------------------------------------------------------------

  /**
   * Formats the instance using a Umi-Time format string.
   *
   * Supported tokens include:
   * - yyyy, yy, y
   * - MM, M
   * - dd, d
   * - uuu, u
   * - sss, s
   * - SSS, SS, S
   * - o (Umi symbol)
   * - G<n> (segment notation)
   * - + (segment refinement)
   *
   * @param spec - Format specification.
   * @returns Formatted string.
   */
  format(spec: string): string {
    let out = spec;

    // -------------------------------------------------------
    // Date tokens
    // -------------------------------------------------------
    const year = this.utc.getUTCFullYear();
    const month = this.utc.getUTCMonth() + 1;
    const day = this.utc.getUTCDate();

    out = out.replace(/yyyy/g, String(year).padStart(4, "0"));
    out = out.replace(/yy/g, String(year % 100).padStart(2, "0"));
    out = out.replace(/y/g, String(year));

    out = out.replace(/MM/g, String(month).padStart(2, "0"));
    out = out.replace(/M/g, String(month));

    out = out.replace(/dd/g, String(day).padStart(2, "0"));
    out = out.replace(/d/g, String(day));

    // -------------------------------------------------------
    // Umi-time tokens
    // -------------------------------------------------------

    out = out.replace(/uuu/g, String(this.umi).padStart(3, "0"));
    out = out.replace(/u/g, String(this.umi));

    out = out.replace(/sss/g, String(this.second).padStart(3, "0"));
    out = out.replace(/s/g, String(this.second));

    // Fractional seconds
    const fractional = this.millisecond / 1000;
    const rawFrac = fractional.toFixed(3).slice(1); // ".XYZ"

    const formatFrac = (length: number): string => {
      const trimmed = rawFrac.slice(0, length).replace(/0+$/, "");
      return trimmed === "." ? "" : trimmed;
    };

    out = out.replace(/SSS/g, formatFrac(4));
    out = out.replace(/SS/g, formatFrac(3));
    out = out.replace(/S/g, formatFrac(2));

    // Umi symbol
    out = out.replace(/o/g, "ᵘ");

    // -------------------------------------------------------
    // Segment tokens: Gx
    // -------------------------------------------------------
    out = out.replace(/G(\d+)/g, (_, totalStr) => {
      const total = Math.floor(Number(totalStr));
      const index = Math.floor(this.segmentIndex(total));
      return `S${index}/${total}`;
    });

    // -------------------------------------------------------
    // Refinement suffix: +
    // -------------------------------------------------------
    out = out.replace(/\+/g, () => {
      const total = 24; // default refinement resolution
      const offset = Math.floor(this.segmentRefinement(total));

      const sign = offset >= 0 ? "+" : "-";
      const abs = Math.abs(offset);

      // zero-pad to 2 or 3 digits depending on magnitude
      const width = abs < 100 ? 2 : 3;
      const padded = String(abs).padStart(width, "0");

      return `${sign}${padded}`;
    });

    return out;
  }

  // ---------------------------------------------------------------------------
  // Solar precision guards
  // ---------------------------------------------------------------------------

  private requireLongitudePrecision(threshold: number = 0): void {
    if (this.longitude.uncertainty > threshold) {
      throw new UmiTimeError("Longitude is too uncertain for this operation.");
    }
  }

  private requireLatitudePrecision(threshold: number = 0): void {
    if (this.latitude.uncertainty > threshold) {
      throw new UmiTimeError("Latitude is too uncertain for this operation.");
    }
  }

  // ---------------------------------------------------------------------------
  // Solar geometry
  // ---------------------------------------------------------------------------

  /**
   * Solar declination angle for the current timestamp.
   *
   * @returns Solar declination in degrees.
   */
  get solarDeclination(): number {
    return getSolarDeclination(this.utc);
  }

  /**
   * Equation of time for the current timestamp.
   *
   * @returns Equation of time value.
   */
  get equationOfTime(): number {
    return getEquationOfTime(this.utc);
  }

  /**
   * Apparent solar position at the stored coordinates.
   *
   * Requires exact latitude and longitude.
   *
   * @returns Solar altitude and azimuth.
   * @throws {UmiTimeError} If coordinate uncertainty exceeds limits.
   */
  get solarPosition(): { altitude: number; azimuth: number } {
    this.requireLongitudePrecision(0);
    this.requireLatitudePrecision(0);

    return getSolarPosition(
      this.utc,
      this.latitude.value,
      this.longitude.value,
    );
  }

  /**
   * Sunrise Umi-Time value for the stored coordinates.
   *
   * Requires exact latitude and longitude.
   *
   * @returns Sunrise UTᵘ.
   * @throws {UmiTimeError} If coordinate uncertainty exceeds limits.
   */
  get sunrise(): number {
    this.requireLongitudePrecision(0);
    this.requireLatitudePrecision(0);

    return getSunriseUT(this.utc, this.latitude.value, this.longitude.value);
  }

  /**
   * Sunset Umi-Time value for the stored coordinates.
   *
   * Requires exact latitude and longitude.
   *
   * @returns Sunset UTᵘ.
   * @throws {UmiTimeError} If coordinate uncertainty exceeds limits.
   */
  get sunset(): number {
    this.requireLongitudePrecision(0);
    this.requireLatitudePrecision(0);

    return getSunsetUT(this.utc, this.latitude.value, this.longitude.value);
  }

  // ---------------------------------------------------------------------------
  // Static: Parse Umi‑Time string
  // ---------------------------------------------------------------------------

  /**
   * Validates parsed Umi-Time components.
   *
   * @param umi - Umi value.
   * @param second - Umi-second value.
   * @param raw - Original source string.
   * @throws {ParseError} If values are outside valid ranges.
   */
  private static validateUmiTime(
    umi: number,
    second: number,
    raw: string,
  ): void {
    if (umi < 0 || umi >= 360) {
      throw new ParseError(`Umi-Time umi out of range in "${raw}"`);
    }
    if (second < 0 || second >= 240) {
      throw new ParseError(`Umi-Time second out of range in "${raw}"`);
    }
  }

  /**
   * Parses a Umi-Time string into a UmiTime instance.
   *
   * Supported forms include:
   *
   * - U123
   * - U123:045
   * - U123:045.5
   * - 2025-06-01U123:045
   * - U123+120
   * - U123P8
   * - U123P8+3
   * - U123S4/24
   * - U123S4/24+2
   *
   * When longitude information is omitted, an approximate longitude
   * is inferred from any segment or phase information present.
   *
   * @param input - Umi-Time string to parse.
   * @param opts - Optional coordinate overrides.
   * @param opts.latitude - Explicit latitude.
   * @param opts.longitude - Explicit longitude.
   * @returns Parsed UmiTime instance.
   * @throws {ParseError} If the input cannot be parsed.
   *
   * @example
   * const t = UmiTime.parse("2025-06-01U180:120");
   *
   * console.log(t.umi);      // 180
   * console.log(t.second);   // 120
   * console.log(t.format("yyyy-MM-dd Uuuu:sss"));
   */
  static parse(
    input: string,
    opts?: { latitude?: number; longitude?: number },
  ): UmiTime {
    let str = input.trim();

    // -------------------------------------------------------
    // Extract date prefix
    // -------------------------------------------------------
    // Time-only values use the epoch. Both YYYYMMDD and YYYY-MM-DD require U.
    const baseDate = new Date(0);
    const dateMatch = str.match(/^(\d{4})(-?)(\d{2})\2(\d{2})U/);
    if (dateMatch) {
      const year = Number(dateMatch[1]);
      const month = Number(dateMatch[3]) - 1;
      const day = Number(dateMatch[4]);
      // Date.UTC maps years 00–99 into the 1900s. Set the full year directly,
      // then reject any month or day that JavaScript rolled into another date.
      baseDate.setUTCFullYear(year, month, day);
      if (
        baseDate.getUTCFullYear() !== year ||
        baseDate.getUTCMonth() !== month ||
        baseDate.getUTCDate() !== day
      ) {
        throw new ParseError(`Invalid calendar date in "${input}"`);
      }
      str = str.slice(dateMatch[0].length);
    } else if (str.startsWith("U")) {
      str = str.slice(1);
    }

    // Keep the documented U123 shorthand. A colon or fraction requires seconds.
    const time = str.match(/^(\d{3})(?::?(\d{3})(\.\d+)?)?/);
    if (!time) {
      throw new ParseError(`Expected Umi-Time umi portion in "${input}"`);
    }
    const umi = Number(time[1]);
    const second = Number(time[2] ?? 0);
    const fractionalSecond = Number(time[3] ?? 0);
    UmiTime.validateUmiTime(umi, second, input);
    str = str.slice(time[0].length);

    let explicitLongitude: number | undefined;
    let segment: { index: number; total: number } | undefined;
    let phase: number | undefined;
    let refinement: number | undefined;

    // Consume exactly one suffix. Only phases and segments allow refinements,
    // including the zero-padded offsets emitted by format().
    if (str) {
      const phaseMatch = str.match(/^P([0-9]|1[0-9]|2[0-3])(?:\+(\d{1,3}))?$/);
      const segmentMatch = str.match(/^S(0|[1-9]\d*)\/([1-9]\d*)(?:\+(\d{1,3}))?$/);
      if (/^[+-]\d{3}$/.test(str)) {
        explicitLongitude = Number(str);
        if (Math.abs(explicitLongitude) > 180) {
          throw new ParseError(`Invalid longitude in "${input}"`);
        }
      } else if (phaseMatch) {
        phase = Number(phaseMatch[1]);
      } else if (segmentMatch) {
        const index = Number(segmentMatch[1]);
        const total = Number(segmentMatch[2]);
        if (!Number.isSafeInteger(total) || index >= total) {
          throw new ParseError(`Invalid segment in "${input}"`);
        }
        segment = { index, total };
      } else {
        throw new ParseError(`Invalid suffix "${str}" in "${input}"`);
      }

      const offset = phaseMatch?.[2] ?? segmentMatch?.[3];
      if (offset !== undefined) {
        refinement = Number(offset);
        if (refinement >= (segment ? 360 / segment.total : 15)) {
          throw new ParseError(`Invalid refinement in "${input}"`);
        }
      }
    }

    // Use the solarEvents helper to convert UTᵘ → UTC timestamp
    const preciseUmi = umi + (second + fractionalSecond) / 240;
    const utcDate = UTToDate(baseDate, preciseUmi);

    // -------------------------------------------------------
    // Infer longitude
    // -------------------------------------------------------
    let longitude: ApproximateValue;

    if (opts?.longitude !== undefined) {
      longitude = { value: opts.longitude, uncertainty: 0 };
    } else if (explicitLongitude !== undefined) {
      longitude = { value: explicitLongitude, uncertainty: 0 };
    } else {
      let width: number;
      let midpoint: number;

      if (segment) {
        const { index, total } = segment;
        const start = (index * 360) / total;
        const end = ((index + 1) * 360) / total;
        const lower = start + (refinement ?? 0);
        // The final refinement can cover only a fraction of one umi.
        const upper = refinement === undefined ? end : Math.min(lower + 1, end);
        width = upper - lower;
        midpoint = lower + width / 2;
      } else if (phase !== undefined) {
        const phaseWidth = 15;
        if (refinement !== undefined) {
          width = 1;
          midpoint = phase * phaseWidth + refinement + width / 2;
        } else {
          width = phaseWidth;
          midpoint = phase * width + width / 2;
        }
      } else {
        width = 360;
        midpoint = 0;
      }

      longitude = {
        value: midpoint - (umi + second / 240),
        uncertainty: width / 2,
      };
    }

    // -------------------------------------------------------
    // Infer latitude (never encoded)
    // -------------------------------------------------------
    const latitude: ApproximateValue =
      opts?.latitude !== undefined
        ? { value: opts.latitude, uncertainty: 0 }
        : { value: 0, uncertainty: 90 };

    return new UmiTime(utcDate, latitude, longitude);
  }
}
