import { makeValidJpeg } from './media.ts';

export const jpeg = makeValidJpeg();
export const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
export const webp = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');
export const mov = Buffer.from('0000001466747970717420200000020071742020', 'hex');
export const webm = Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810242858102', 'hex');
export const mkv = Buffer.from('1a45dfa3a34286810142f7810142f2810442f381084282886d6174726f736b614287810442858102', 'hex');

export function transportStream(packet: 188 | 192) {
  const stream = Buffer.alloc(packet * 5, 0xff);
  for (let start = 0; start < stream.length; start += packet) {
    if (packet === 192) stream.writeUInt32BE(start, start);
    // Null packet (PID 0x1fff), payload only.
    stream.set([0x47, 0x1f, 0xff, 0x10], start + packet - 188);
  }
  return stream;
}

function utf16(text: string) {
  const le = Buffer.from(text, 'utf16le');
  return [le, Buffer.from(le).swap16()];
}

// In both languages a 0x9b continuation byte precedes a code point straddling byte 512.
function splitHtml(text: string) {
  const start = '\ufeff<html>private-detail ' + text;
  return Buffer.from(start + ' '.repeat(511 - Buffer.byteLength(start)) + text + '</html>');
}

export const localErrorPages = [
  Buffer.from('<h1>Gateway Timeout</h1>'.repeat(17)),
  Buffer.from('G'.repeat(400)),
  ...['Bad gateway', '502 Bad Gateway', 'Error', 'Gateway – unavailable', 'Gateway 网关错误', '⚠️ 网关错误']
    .flatMap(message => [...utf16(message), ...utf16(message + '\0')]),
  ...utf16('\ufeff<!-- proxy --><html>private-detail</html>\0'),
  ...utf16('\ufeff<center><h1>502 Bad Gateway</h1></center>'),
  Buffer.from('\x1b[31m<html>private-detail</html>\x1b[0m\0'),
  Buffer.from('\x9b31mBad gateway\x9b0m', 'latin1'),
  Buffer.from('\x1b[38:2::255:0:0mBad gateway\x1b[0m'),
  Buffer.from('<html><body><svg/></body></html>'),
  Buffer.from('x'.repeat(511) + '\x1b[0m'),
  splitHtml('国内网关错误'), splitHtml('アクセスできません'),
  Buffer.from('fixture\0'), Buffer.from('AQID', 'base64'),
];
