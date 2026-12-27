/**
 * Conservative channel bounds for the browser waveform preflight, not a decoder.
 * Unknown layouts require precomputed peaks. Headers cannot bound decoder scratch memory.
 * References: RFC 9639 (FLAC), RFC 7845 (Opus), Xiph Vorbis I identification,
 * Microsoft WAVEFORMATEXTENSIBLE, ISO BMFF sample entries / MPEG-4 AudioSpecificConfig,
 * WebM container guidelines and Matroska Codec Mappings.
 */
export function audioChannelBound(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const text = (at, value) => at >= 0 && at + value.length <= bytes.length
        && [...value].every((char, index) => bytes[at + index] === char.charCodeAt(0));
    const u16 = (at, little = false) => view.getUint16(at, little);
    const u32 = (at, little = false) => view.getUint32(at, little);
    const valid = channels => Number.isSafeInteger(channels) && channels > 0;
    const result = (format, channels) => valid(channels) ? { format, channels } : null;

    function wave() {
        const end = u32(4, true) + 8;
        if (end > bytes.length || !text(8, "WAVE")) return null;
        let channels = 0, chunks = 0;
        for (let at = 12; at + 8 <= end;) {
            if (++chunks > 100000) return null;
            const size = u32(at + 4, true), data = at + 8;
            if (data + size > end) return null;
            if (text(at, "fmt ")) {
                if (size < 16) return null;
                let format = u16(data, true);
                if (format === 0xfffe) {
                    if (size < 40 || u16(data + 16, true) < 22) return null;
                    // Only the standard PCM/IEEE-float GUID family has a fixed declared layout.
                    const guid = [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];
                    if (!guid.every((value, index) => bytes[data + 26 + index] === value)) return null;
                    format = u16(data + 24, true);
                }
                if (![1, 3].includes(format)) return null;
                channels = Math.max(channels, u16(data + 2, true));
            }
            at = data + size + (size & 1);
        }
        return result("wave", channels);
    }
    function flac(at) {
        if (!text(at, "fLaC") || at + 42 > bytes.length || (bytes[at + 4] & 127) !== 0
            || (bytes[at + 5] * 65536 + bytes[at + 6] * 256 + bytes[at + 7]) !== 34) return null;
        return result("flac", ((bytes[at + 20] >> 1) & 7) + 1);
    }
    function ogg() {
        const streams = new Map();
        let pages = 0;
        for (let at = 0; at < bytes.length;) {
            if (++pages > 100000) return null;
            if (!text(at, "OggS") || bytes[at + 4] !== 0 || at + 27 > bytes.length) return null;
            const segments = bytes[at + 26], data = at + 27 + segments;
            if (data > bytes.length) return null;
            let size = 0;
            for (let i = at + 27; i < data; i++) size += bytes[i];
            if (data + size > bytes.length) return null;
            const serial = u32(at + 14, true);
            if (bytes[at + 5] & 2) {
                if (streams.size >= 256 || streams.has(serial) || !segments || (bytes[at + 5] & 1)) return null;
                let channels = 0;
                if (size >= 19 && text(data, "OpusHead") && bytes[data + 8] < 16) channels = bytes[data + 9];
                else if (size >= 30 && bytes[data] === 1 && text(data + 1, "vorbis") && u32(data + 7, true) === 0) channels = bytes[data + 11];
                else return null;
                if (!valid(channels)) return null;
                streams.set(serial, channels);
            } else if (!streams.has(serial)) return null;
            at = data + size;
        }
        // Sum is conservative for both simultaneous streams and sequential chains.
        return result("ogg", [...streams.values()].reduce((sum, channels) => sum + channels, 0));
    }
    function webm() {
        // Metadata only: packet payloads are skipped, and every traversed element has
        // a bounded size/count. Unknown lengths are legal only for Segment/Cluster.
        const SEGMENT = 0x18538067, CLUSTER = 0x1f43b675, TRACKS = 0x1654ae6b;
        const levelOne = new Set([0x114d9b74, 0x1549a966, CLUSTER, TRACKS,
            0x1c53bb6b, 0x1941a469, 0x1043a770, 0x1254c367]);
        let elements = 0;
        function vint(at, end, id = false) {
            if (at >= end || !bytes[at]) throw new RangeError("Invalid EBML integer");
            let length = 1, marker = 128;
            while (!(bytes[at] & marker)) { marker >>= 1; length++; }
            if (length > (id ? 4 : 8) || at + length > end) throw new RangeError("Invalid EBML length");
            let value = id ? bytes[at] : bytes[at] & (marker - 1);
            let unknown = !id && value === marker - 1;
            for (let n = 1; n < length; n++) {
                value = value * 256 + bytes[at + n];
                unknown = unknown && bytes[at + n] === 255;
            }
            if (!unknown && !Number.isSafeInteger(value)) throw new RangeError("Unsafe EBML length");
            return { value, length, unknown };
        }
        function element(at, end, allowUnknown = false) {
            if (++elements > 100000) throw new RangeError("Too many EBML elements");
            const id = vint(at, end, true), size = vint(at + id.length, end);
            const data = at + id.length + size.length;
            if (size.unknown && (!allowUnknown || (id.value !== SEGMENT && id.value !== CLUSTER))) throw new RangeError("Unknown EBML length");
            const stop = size.unknown ? end : data + size.value;
            if (!Number.isSafeInteger(stop) || stop > end) throw new RangeError("Truncated EBML element");
            return { id: id.value, data, end: stop, unknown: size.unknown };
        }
        function uint(item) {
            if (item.end - item.data < 1 || item.end - item.data > 8) throw new RangeError("Invalid EBML uint");
            let value = 0;
            for (let at = item.data; at < item.end; at++) value = value * 256 + bytes[at];
            if (!Number.isSafeInteger(value)) throw new RangeError("Unsafe EBML uint");
            return value;
        }
        const isText = (item, value) => item.end - item.data === value.length && text(item.data, value);
        function codecChannels(codec, privateData) {
            if (!privateData) return 0;
            let at = privateData.data;
            if (isText(codec, "A_OPUS")) {
                if (at + 19 > privateData.end || !text(at, "OpusHead") || bytes[at + 8] >= 16) return 0;
                return bytes[at + 9];
            }
            if (!isText(codec, "A_VORBIS") || bytes[at++] !== 2) return 0;
            // Matroska stores the three Vorbis headers with Xiph lacing. Bound the
            // lacing work as well as its offsets, even for a malicious CodecPrivate.
            const lengths = [];
            let laces = 0;
            for (let packet = 0; packet < 2; packet++) {
                let size = 0, value;
                do {
                    if (at >= privateData.end || ++laces > 10000) return 0;
                    value = bytes[at++]; size += value;
                } while (value === 255);
                lengths.push(size);
            }
            if (lengths[0] < 30 || at + lengths[0] + lengths[1] >= privateData.end
                || bytes[at] !== 1 || !text(at + 1, "vorbis") || u32(at + 7, true) !== 0) return 0;
            return bytes[at + 11];
        }
        function track(entry) {
            let type = 0, codec = null, privateData = null, audio = null, encoded = false;
            const seen = new Set();
            for (let at = entry.data; at < entry.end;) {
                const item = element(at, entry.end); at = item.end;
                if ([0x83, 0x86, 0x63a2, 0xe1, 0x6d80].includes(item.id)) {
                    if (seen.has(item.id)) return null;
                    seen.add(item.id);
                }
                if (item.id === 0x83) type = uint(item);
                else if (item.id === 0x86) codec = item;
                else if (item.id === 0x63a2) privateData = item;
                else if (item.id === 0xe1) audio = item;
                else if (item.id === 0x6d80) encoded = true;
            }
            if (!type) return null;
            if (type !== 2) return 0;
            if (!codec || !audio || encoded) return null;
            let channels = 1, hasChannels = false;
            for (let at = audio.data; at < audio.end;) {
                const item = element(at, audio.end); at = item.end;
                if (item.id === 0x9f) {
                    if (hasChannels) return null;
                    channels = uint(item); hasChannels = true;
                }
            }
            const decodedChannels = codecChannels(codec, privateData);
            if (!valid(channels) || !valid(decodedChannels)) return null;
            return Math.max(channels, decodedChannels);
        }
        function tracks(parent) {
            let channels = 0;
            for (let at = parent.data; at < parent.end;) {
                const item = element(at, parent.end); at = item.end;
                if (item.id !== 0xae) continue;
                const count = track(item);
                if (count === null) return null;
                channels += count;
            }
            return channels;
        }
        function clusterEnd(cluster) {
            if (!cluster.unknown) return cluster.end;
            // A live WebM Cluster ends at the next Segment-level element. Its
            // blocks have finite sizes, so their compressed bytes need no scan.
            for (let at = cluster.data; at < cluster.end;) {
                if (levelOne.has(vint(at, cluster.end, true).value)) return at;
                const item = element(at, cluster.end);
                if (item.unknown) throw new RangeError("Invalid live WebM cluster");
                at = item.end;
                if (at === cluster.end) return at;
            }
            return cluster.end;
        }
        const header = element(0, bytes.length);
        if (header.id !== 0x1a45dfa3) return null;
        let docType = false;
        for (let at = header.data; at < header.end;) {
            const item = element(at, header.end); at = item.end;
            if (item.id === 0x4282) {
                if (docType || !isText(item, "webm")) return null;
                docType = true;
            }
        }
        if (!docType) return null;
        let channels = 0;
        for (let at = header.end; at < bytes.length;) {
            const segment = element(at, bytes.length, true); at = segment.end;
            if (segment.id === 0xec || segment.id === 0xbf) continue;
            if (segment.id !== SEGMENT) return null;
            for (let position = segment.data; position < segment.end;) {
                const item = element(position, segment.end, true);
                if (item.unknown && item.id !== CLUSTER) return null;
                position = item.id === CLUSTER ? clusterEnd(item) : item.end;
                if (item.id !== TRACKS) continue;
                const count = tracks(item);
                if (count === null) return null;
                channels += count;
            }
        }
        // Sum is conservative if the browser selects one of several audio tracks.
        return result("webm", channels);
    }
    function id3End() {
        if (!text(0, "ID3")) return 0;
        if (bytes.length < 10 || ![2, 3, 4].includes(bytes[3]) || bytes.slice(6, 10).some(value => value & 128)) return -1;
        const size = bytes.slice(6, 10).reduce((size, value) => size * 128 + value, 0);
        const end = 10 + size + (bytes[3] === 4 && (bytes[5] & 16) ? 10 : 0);
        return end < bytes.length ? end : -1;
    }
    function mpegFrame(at) {
        if (at < 0 || at + 4 > bytes.length || bytes[at] !== 255 || (bytes[at + 1] & 224) !== 224) return 0;
        const version = (bytes[at + 1] >> 3) & 3, layer = (bytes[at + 1] >> 1) & 3;
        const bitrate = bytes[at + 2] >> 4, frequency = (bytes[at + 2] >> 2) & 3, padding = (bytes[at + 2] >> 1) & 1;
        if (version === 1 || layer !== 1 || !bitrate || bitrate === 15 || frequency === 3) return 0;
        const v1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
        const low = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
        const rate = [44100, 48000, 32000][frequency] / (version === 3 ? 1 : version === 2 ? 2 : 4);
        const kbps = (version === 3 ? v1 : low)[bitrate];
        return Math.floor((version === 3 ? 144000 : 72000) * kbps / rate) + padding;
    }
    function adts(start) {
        let channels = 0, frames = 0;
        for (let at = start; at < bytes.length;) {
            if (++frames > 250000) return null;
            if (at + 7 > bytes.length || bytes[at] !== 255 || (bytes[at + 1] & 246) !== 240
                || ((bytes[at + 2] >> 2) & 15) >= 13) return null;
            const config = ((bytes[at + 2] & 1) << 2) | (bytes[at + 3] >> 6);
            if (!config) return null; // Program Config Element requires a real decoder.
            const size = ((bytes[at + 3] & 3) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
            if (size < (bytes[at + 1] & 1 ? 7 : 9) || at + size > bytes.length) return null;
            channels = Math.max(channels, config === 7 ? 8 : Math.max(2, config)); // Implicit parametric stereo.
            at += size;
        }
        return result("aac", channels);
    }
    let boxCount = 0;
    function boxes(start, end) {
        const found = [];
        for (let at = start; at < end;) {
            if (++boxCount > 10000 || at + 8 > end) throw new RangeError("Invalid audio boxes");
            let size = u32(at), header = 8;
            if (size === 1) {
                if (at + 16 > end) throw new RangeError("Truncated audio box");
                size = u32(at + 8) * 4294967296 + u32(at + 12); header = 16;
            }
            else if (size === 0) size = end - at;
            if (!Number.isSafeInteger(size) || size < header || at + size > end) throw new RangeError("Invalid audio box size");
            found.push({ at, data: at + header, end: at + size });
            at += size;
        }
        return found;
    }
    const child = (parent, name) => boxes(parent.data, parent.end).find(box => text(box.at + 4, name));
    let descriptorCount = 0;
    function descriptors(start, end) {
        const found = [];
        for (let at = start; at < end;) {
            if (++descriptorCount > 10000) throw new RangeError("Too many audio descriptors");
            const tag = bytes[at++]; let size = 0, last = false;
            for (let n = 0; n < 4 && at < end; n++) {
                const value = bytes[at++]; size = size * 128 + (value & 127);
                if (!(value & 128)) { last = true; break; }
            }
            if (!last || at + size > end) throw new RangeError("Invalid audio descriptor");
            found.push({ tag, data: at, end: at + size }); at += size;
        }
        return found;
    }
    function aacConfig(start, end) {
        let bit = start * 8;
        const read = count => {
            if (bit + count > end * 8) throw new RangeError("Truncated audio config");
            let value = 0;
            while (count--) { value = value * 2 + ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; }
            return value;
        };
        const objectType = () => { const value = read(5); return value === 31 ? 32 + read(6) : value; };
        const frequency = () => { const index = read(4); if (index === 15) return read(24) > 0; return index < 13; };
        let type = objectType();
        if (!frequency()) return null;
        const config = read(4);
        if (type === 5 || type === 29) { if (!frequency()) return null; type = objectType(); }
        if (![1, 2, 3, 4].includes(type) || config < 1 || config > 7) return null;
        return config === 7 ? 8 : Math.max(2, config);
    }
    function esds(box) {
        const es = descriptors(box.data + 4, box.end).find(item => item.tag === 3);
        if (!es || es.data + 3 > es.end) return null;
        let at = es.data + 3;
        const flags = bytes[es.data + 2];
        if (flags & 128) at += 2;
        if (flags & 64) at += 1 + bytes[at];
        if (flags & 32) at += 2;
        const config = descriptors(at, es.end).find(item => item.tag === 4);
        if (!config || config.data + 13 > config.end || bytes[config.data] !== 0x40) return null;
        const specific = descriptors(config.data + 13, config.end).find(item => item.tag === 5);
        return specific ? aacConfig(specific.data, specific.end) : null;
    }
    function mp4() {
        const moov = boxes(0, bytes.length).find(box => text(box.at + 4, "moov"));
        if (!moov) return null;
        let channels = 0;
        for (const track of boxes(moov.data, moov.end).filter(box => text(box.at + 4, "trak"))) {
            const media = child(track, "mdia"), handler = media && child(media, "hdlr");
            if (!handler || handler.data + 12 > handler.end) return null;
            if (!text(handler.data + 8, "soun")) continue;
            const minf = child(media, "minf"), stbl = minf && child(minf, "stbl"), stsd = stbl && child(stbl, "stsd");
            if (!stsd || stsd.data + 8 > stsd.end) return null;
            const entries = boxes(stsd.data + 8, stsd.end);
            if (entries.length !== u32(stsd.data + 4) || !entries.length) return null;
            let trackChannels = 0;
            for (const entry of entries) {
                // mp4a's legacy channelcount can say 2 even for 5.1: inspect the codec config.
                if (!text(entry.at + 4, "mp4a") || entry.data + 28 > entry.end || u16(entry.data + 8) !== 0) return null;
                const config = boxes(entry.data + 28, entry.end).find(box => text(box.at + 4, "esds"));
                const count = config && esds(config);
                if (!valid(count)) return null;
                trackChannels = Math.max(trackChannels, count);
            }
            channels += trackChannels;
        }
        return result("mp4-aac", channels);
    }
    try {
        if (text(0, "RIFF")) return wave();
        if (text(0, "fLaC")) return flac(0);
        if (text(0, "OggS")) return ogg();
        if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return webm();
        if (text(4, "ftyp")) return mp4();
        const start = id3End();
        if (start < 0) return null;
        if (text(start, "fLaC")) return flac(start);
        const frame = mpegFrame(start);
        if (frame && mpegFrame(start + frame)) return result("mpeg-audio", 2);
        if (bytes[start] === 255 && (bytes[start + 1] & 246) === 240) return adts(start);
        return null;
    } catch { return null; }
}
