import { test } from "node:test";
import assert from "node:assert/strict";
import { audioChannelBound } from "../scripts/ui/AudioMetadata.js";

const text = value => new TextEncoder().encode(value);
const join = (...arrays) => {
    const bytes = new Uint8Array(arrays.reduce((size, array) => size + array.length, 0));
    let at = 0;
    for (const array of arrays) { bytes.set(array, at); at += array.length; }
    return bytes;
};
const be32 = value => { const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, value); return bytes; };
const box = (type, ...contents) => { const data = join(...contents); return join(be32(data.length + 8), text(type), data); };
const descriptor = (tag, data) => {
    let size = data.length;
    const encoded = [size & 127];
    while (size >= 128) { size = Math.floor(size / 128); encoded.unshift((size & 127) | 128); }
    return join(new Uint8Array([tag, ...encoded]), data);
};
const ebmlId = id => new Uint8Array(id.match(/../g).map(byte => Number.parseInt(byte, 16)));
const ebmlSize = size => {
    let length = 1;
    while (size >= 2 ** (7 * length) - 1) length++;
    const bytes = new Uint8Array(length);
    for (let index = length - 1; index >= 0; index--) { bytes[index] = size % 256; size = Math.floor(size / 256); }
    bytes[0] |= 1 << (8 - length);
    return bytes;
};
const ebml = (id, ...contents) => {
    const data = join(...contents);
    return join(ebmlId(id), ebmlSize(data.length), data);
};
const liveEbml = (id, ...contents) => join(ebmlId(id), new Uint8Array([1, 255, 255, 255, 255, 255, 255, 255]), ...contents);
function webmTrack(channels, { codec = "opus", declared = channels, type = 2, extra = new Uint8Array() } = {}) {
    let privateData;
    if (codec === "opus") {
        privateData = new Uint8Array(channels > 2 ? 21 + channels : 19); privateData.set(text("OpusHead"));
        privateData[8] = 1; privateData[9] = channels;
        if (channels === 6) privateData.set([1, 4, 2, 0, 4, 1, 2, 3, 5], 18);
        else if (channels === 8) privateData.set([1, 5, 3, 0, 6, 1, 2, 3, 4, 5, 7], 18);
    } else {
        const identification = new Uint8Array(30);
        identification[0] = 1; identification.set(text("vorbis"), 1); identification[11] = channels;
        privateData = join(new Uint8Array([2, 30, 7]), identification, new Uint8Array([3]), text("vorbis"), new Uint8Array([5]), text("vorbis"));
    }
    const audio = ebml("e1", declared == null ? new Uint8Array() : ebml("9f", new Uint8Array([declared])));
    return ebml("ae", ebml("83", new Uint8Array([type])), ebml("86", text(codec === "opus" ? "A_OPUS" : "A_VORBIS")),
        ebml("63a2", privateData), audio, extra);
}
function webm(tracks, { live = false, before = new Uint8Array(), after = new Uint8Array(), docType = "webm" } = {}) {
    return join(ebml("1a45dfa3", ebml("4282", text(docType))),
        (live ? liveEbml : ebml)("18538067", before, ebml("1654ae6b", ...tracks), after));
}
function wave(channels, extensible = false) {
    const bytes = new Uint8Array(extensible ? 68 : 44), view = new DataView(bytes.buffer);
    bytes.set(text("RIFF")); bytes.set(text("WAVEfmt "), 8);
    view.setUint32(4, bytes.length - 8, true); view.setUint32(16, extensible ? 40 : 16, true);
    view.setUint16(20, extensible ? 0xfffe : 1, true); view.setUint16(22, channels, true);
    if (extensible) {
        view.setUint16(36, 22, true);
        bytes.set([1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113], 44);
    }
    bytes.set(text("data"), bytes.length - 8);
    return bytes;
}
function flac(channels) {
    const bytes = new Uint8Array(42);
    bytes.set(text("fLaC")); bytes[4] = 128; bytes[7] = 34; bytes[20] = (channels - 1) << 1;
    return bytes;
}
function ogg(channels, codec = "opus", serial = 1) {
    const packet = new Uint8Array(codec === "opus" ? 19 : 30);
    if (codec === "opus") { packet.set(text("OpusHead")); packet[8] = 1; packet[9] = channels; }
    else { packet[0] = 1; packet.set(text("vorbis"), 1); packet[11] = channels; }
    const page = new Uint8Array(28);
    page.set(text("OggS")); page[5] = 2; page[26] = 1; page[27] = packet.length;
    new DataView(page.buffer).setUint32(14, serial, true);
    return join(page, packet);
}
function adts(config) {
    return new Uint8Array([255, 241, 0x50 | (config >> 2), (config & 3) << 6, 0, 0xff, 0xfc]);
}
function mp4(config = 6, overrides = {}) {
    const asc = overrides.asc ?? new Uint8Array([0x12, config << 3]);
    const decoder = new Uint8Array(13); decoder[0] = 0x40;
    const esds = box("esds", new Uint8Array(4), overrides.descriptors ?? descriptor(3, join(new Uint8Array([0, 1, 0]),
        descriptor(4, join(decoder, descriptor(5, asc))))));
    const sampleEntry = new Uint8Array(28);
    sampleEntry[7] = 1; sampleEntry[17] = 2; // Legacy mp4a channelcount often still says stereo.
    const stsd = box("stsd", new Uint8Array(4), be32(1), box(overrides.codec ?? "mp4a", sampleEntry, esds));
    const hdlr = box("hdlr", new Uint8Array(8), text("soun"));
    return join(box("ftyp", text("M4A "), new Uint8Array(4)), box("moov", box("trak", box("mdia", hdlr,
        box("minf", box("stbl", stsd))))));
}

test("WAVE reads channel count including extensible PCM rather than assuming stereo", () => {
    for (const channels of [1, 2, 6, 8]) for (const extensible of [false, true]) {
        assert.deepEqual(audioChannelBound(wave(channels, extensible)), { format: "wave", channels });
    }
    const unknown = wave(6, true); unknown[44] = 85;
    assert.equal(audioChannelBound(unknown), null);
    assert.equal(audioChannelBound(wave(0)), null);
});

test("FLAC STREAMINFO preserves all channel counts and validates its required block", () => {
    for (const channels of [1, 2, 6, 8]) assert.deepEqual(audioChannelBound(flac(channels)), { format: "flac", channels });
    const broken = flac(6); broken[7] = 33;
    assert.equal(audioChannelBound(broken), null);
});

test("FLAC accepts a bounded leading ID3v2 tag, including the v2.4 footer", () => {
    for (const version of [2, 3, 4]) for (const footer of version === 4 ? [false, true] : [false]) {
        const tag = join(text("ID3"), new Uint8Array([version, 0, footer ? 16 : 0, 0, 0, 0, 3]), new Uint8Array(3));
        const bytes = join(tag, footer ? join(text("3DI"), tag.slice(3, 10)) : new Uint8Array(), flac(6));
        assert.deepEqual(audioChannelBound(bytes), { format: "flac", channels: 6 });
        bytes[9] = 127;
        assert.equal(audioChannelBound(bytes), null);
    }
});

test("MPEG audio codec upper bound includes later stereo frames and ID3 metadata", () => {
    const frames = new Uint8Array(834);
    frames.set([255, 251, 144, 192]); frames.set([255, 251, 144, 0], 417);
    assert.deepEqual(audioChannelBound(frames), { format: "mpeg-audio", channels: 2 });
    const id3 = join(text("ID3"), new Uint8Array([4, 0, 0, 0, 0, 0, 3]), new Uint8Array(3));
    assert.equal(audioChannelBound(join(id3, frames)).channels, 2);
    assert.equal(audioChannelBound(frames.slice(0, 4)), null);
});

test("Ogg includes all Opus/Vorbis logical stream layouts and fails closed on unknown streams", () => {
    assert.equal(audioChannelBound(ogg(6)).channels, 6);
    assert.equal(audioChannelBound(ogg(8, "vorbis")).channels, 8);
    assert.equal(audioChannelBound(join(ogg(2), ogg(6, "vorbis", 2))).channels, 8);
    const unknown = ogg(2); unknown[28] = 0;
    assert.equal(audioChannelBound(join(ogg(2, "opus", 3), unknown)), null);
    assert.equal(audioChannelBound(ogg(0)), null);
});

test("AAC ADTS covers implicit stereo and every frame layout; PCE layouts require precomputation", () => {
    assert.equal(audioChannelBound(adts(1)).channels, 2);
    assert.equal(audioChannelBound(adts(6)).channels, 6);
    assert.equal(audioChannelBound(join(adts(2), adts(7))).channels, 8);
    assert.equal(audioChannelBound(adts(0)), null);
});

test("M4A consults AudioSpecificConfig instead of the legacy stereo sample-entry field", () => {
    assert.deepEqual(audioChannelBound(mp4(6)), { format: "mp4-aac", channels: 6 });
    assert.equal(audioChannelBound(mp4(2)).channels, 2);
    assert.equal(audioChannelBound(mp4(0)), null);
    assert.equal(audioChannelBound(mp4(6, { codec: "alac" })), null);
    assert.equal(audioChannelBound(mp4(6, { asc: new Uint8Array([0xf8, 0xff]) })), null);
});

test("M4A descriptor parsing has one shared work limit across nested descriptor lists", () => {
    const padding = count => new Uint8Array(count * 2).map((_, index) => index % 2 ? 0 : 0x7f);
    const decoder = new Uint8Array(13); decoder[0] = 0x40;
    const config = descriptor(4, join(decoder, descriptor(5, new Uint8Array([0x12, 0x30]))));
    const valid = descriptor(3, join(new Uint8Array([0, 1, 0]), padding(100), config));
    assert.equal(audioChannelBound(mp4(6, { descriptors: join(padding(100), valid) })).channels, 6);
    assert.equal(audioChannelBound(mp4(6, { descriptors: join(padding(10001), valid) })), null);
    const nested = descriptor(3, join(new Uint8Array([0, 1, 0]), padding(5000), config));
    assert.equal(audioChannelBound(mp4(6, { descriptors: join(padding(6000), nested) })), null);
});

test("WebM reads Opus/Vorbis codec headers and keeps the largest declared channel layout", () => {
    for (const codec of ["opus", "vorbis"]) for (const channels of [1, 2, 6, 8]) {
        assert.deepEqual(audioChannelBound(webm([webmTrack(channels, { codec })])), { format: "webm", channels });
        assert.equal(audioChannelBound(webm([webmTrack(channels, { codec, declared: 1 })])).channels, channels);
    }
    assert.equal(audioChannelBound(webm([webmTrack(1, { declared: 6 })])).channels, 6);
    assert.equal(audioChannelBound(webm([webmTrack(1, { declared: null })])).channels, 1);
    assert.equal(audioChannelBound(webm([webmTrack(2), webmTrack(6, { codec: "vorbis" }), webmTrack(8, { type: 1 })])).channels, 8);
});

test("WebM supports finite and live Segment/Cluster lengths without inspecting block payloads", () => {
    // Deliberate Tracks-looking packet bytes must stay opaque to the metadata parser.
    const block = ebml("a3", ebml("1654ae6b", webmTrack(8)));
    const first = liveEbml("1f43b675", ebml("e7", new Uint8Array([0])), block);
    const second = ebml("1f43b675", block);
    for (const live of [false, true]) {
        assert.equal(audioChannelBound(webm([webmTrack(2)], { live, after: join(first, second) })).channels, 2);
        assert.equal(audioChannelBound(webm([webmTrack(6)], { live, before: first, after: first })).channels, 6);
    }
});

test("WebM fails closed for unknown codecs, encoded headers, malformed lengths and excessive elements", () => {
    const unknown = webm([webmTrack(2)]);
    const codecAt = unknown.findIndex((_, index) => text("A_OPUS").every((byte, offset) => unknown[index + offset] === byte));
    unknown[codecAt] = 88;
    assert.equal(audioChannelBound(unknown), null);
    assert.equal(audioChannelBound(webm([webmTrack(2)], { docType: "matroska" })), null);
    assert.equal(audioChannelBound(webm([webmTrack(2, { extra: ebml("6d80") })])), null);
    assert.equal(audioChannelBound(webm([webmTrack(0)])), null);
    assert.equal(audioChannelBound(webm([webmTrack(2, { extra: liveEbml("1f43b675") })])), null);
    const invalidSize = join(ebml("1a45dfa3", ebml("4282", text("webm"))), ebmlId("18538067"), new Uint8Array([0]));
    assert.equal(audioChannelBound(invalidSize), null);
    const many = new Uint8Array(200002);
    for (let at = 0; at < many.length; at += 2) { many[at] = 0xec; many[at + 1] = 0x80; }
    assert.equal(audioChannelBound(webm([webmTrack(2)], { after: many })), null);
});

test("truncated and corrupt container lengths return unknown without reading outside the input", () => {
    for (const fixture of [wave(6), flac(6), ogg(6), adts(6), mp4(6), webm([webmTrack(6)])]) {
        for (let length = 0; length < fixture.length; length++) {
            assert.doesNotThrow(() => audioChannelBound(fixture.slice(0, length)));
        }
    }
    const corrupt = mp4(6); corrupt.set(be32(0xffffffff));
    assert.equal(audioChannelBound(corrupt), null);
    assert.equal(audioChannelBound(new Uint8Array([1, 2, 3])), null);
});
