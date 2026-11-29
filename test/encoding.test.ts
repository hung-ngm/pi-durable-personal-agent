import { describe, expect, it } from "vitest";
import {
	fromBase64,
	fromBase64Url,
	fromBinaryString,
	sha256Hex,
	toBase64,
	toBase64Url,
	toBinaryString,
	toHex,
} from "../src/lib/encoding";

const bytes = (...values: number[]) => Uint8Array.from(values);

describe("encoding", () => {
	it("writes Base64 with padding and Base64url without it", () => {
		const value = bytes(0xfb, 0xff, 0xbf);
		expect(toBase64(value)).toBe("+/+/");
		expect(toBase64Url(value)).toBe("-_-_");
		expect(toBase64(bytes(0x61))).toBe("YQ==");
		expect(toBase64Url(bytes(0x61))).toBe("YQ");
	});

	it("reads back what it writes in either alphabet", () => {
		const value = Uint8Array.from({ length: 256 }, (_, index) => index);
		expect(fromBase64(toBase64(value))).toEqual(value);
		expect(fromBase64Url(toBase64Url(value))).toEqual(value);
	});

	it("turns each of the 256 byte values into one character and back", () => {
		const value = Uint8Array.from({ length: 256 }, (_, index) => index);
		const text = toBinaryString(value);
		expect([...text].map((char) => char.charCodeAt(0))).toEqual([...value]);
		expect(fromBinaryString(text)).toEqual(value);
		expect(new TextDecoder("latin1").decode(value.subarray(0x80, 0x81))).toBe("\u20ac");
		expect(text[0x80]).toBe("\u0080");
	});

	it("encodes more bytes than one argument list can spread", () => {
		const value = new Uint8Array(200_000).fill(7);
		expect(fromBase64(toBase64(value))).toEqual(value);
	});

	it("writes lowercase hex and the SHA-256 digest of text or bytes", async () => {
		expect(toHex(bytes(0, 15, 255))).toBe("000fff");
		const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
		expect(await sha256Hex("abc")).toBe(abc);
		expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(abc);
	});
});
