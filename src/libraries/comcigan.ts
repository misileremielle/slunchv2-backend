import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';

const BASE_URL = 'http://comci.net:4082';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
/** The bootstrap page rotates its token, routes, keys and field names; re-read it at least this often. */
const SESSION_TTL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

export enum Weekday {
  Monday = 1,
  Tuesday = 2,
  Wednesday = 3,
  Thursday = 4,
  Friday = 5,
}

export interface Region {
  name: string;
}

export interface SchoolData {
  code: number;
  name: string;
  region: Region;
}

export type Timetable = {
  subject: string;
  teacher: string;
  changed: boolean;
} & ({ changed: true; originalSubject: string; originalTeacher: string } | { changed: false });

type TimetableResult = Timetable | Timetable[] | Timetable[][] | Timetable[][][] | Timetable[][][][];

type RawCell = number | string | undefined;
type RawTimetable = RawCell[][][][];
type ParsedResponse = Record<string, unknown>;

/** Everything read from one load of comcigan's `/st` page. All of it rotates between loads. */
export interface Session {
  token: string;
  cookie: string;
  /** Path of the single POST endpoint used for both search and timetable requests. */
  endpoint: string;
  /** Suffix appended to every request payload. */
  suffix: string;
  searchPrefix: string;
  timetablePrefix: string;
  aesKey: Buffer;
  xorKey: number[];
  /** `entry[0] / schoolIndexDivisor + 2` is the index of the school code in a search result entry. */
  schoolIndexDivisor: number;
  fields: { teachers: string; subjects: string; original: string; daily: string };
}

export class School {
  code: number;
  name: string;
  region: Region;

  constructor(
    private readonly client: Comcigan,
    data: SchoolData
  ) {
    this.code = data.code;
    this.name = data.name;
    this.region = data.region;
  }

  static async fromName(name: string): Promise<School> {
    const comcigan = new Comcigan();
    const schools = await comcigan.searchSchools(name);
    return schools[0];
  }

  async getTimetable(): Promise<Timetable[][][][]>;
  async getTimetable(nextweek: boolean): Promise<Timetable[][][][]>;
  async getTimetable(grade: number): Promise<Timetable[][][]>;
  async getTimetable(grade: number, nextweek: boolean): Promise<Timetable[][][]>;
  async getTimetable(grade: number, cls: number): Promise<Timetable[][]>;
  async getTimetable(grade: number, cls: number, nextweek: boolean): Promise<Timetable[][]>;
  async getTimetable(grade: number, cls: number, day: Weekday): Promise<Timetable[]>;
  async getTimetable(grade: number, cls: number, day: Weekday, nextweek: boolean): Promise<Timetable[]>;
  async getTimetable(grade: number, cls: number, day: Weekday, period: number): Promise<Timetable>;
  async getTimetable(grade?: number | boolean, cls?: number | boolean, day?: Weekday | boolean, period?: number | boolean): Promise<TimetableResult> {
    const nextweek = typeof grade === 'boolean' ? grade : typeof cls === 'boolean' ? cls : typeof day === 'boolean' ? day : typeof period === 'boolean' ? period : false;

    if (typeof grade !== 'number') return this.client.getTimetable(this.code, nextweek);
    if (typeof cls !== 'number') return this.client.getTimetable(this.code, grade, nextweek);
    if (typeof day !== 'number') return this.client.getTimetable(this.code, grade, cls, nextweek);
    if (typeof period !== 'number') return this.client.getTimetable(this.code, grade, cls, day, nextweek);
    return this.client.getTimetable(this.code, grade, cls, day, period);
  }
}

class SessionManager {
  private session: Session | null = null;
  private fetchedAt = 0;
  private pending: Promise<Session> | null = null;

  async get(refresh = false): Promise<Session> {
    if (!refresh && this.session && Date.now() - this.fetchedAt < SESSION_TTL_MS) return this.session;
    this.pending ??= loadSession()
      .then((session) => {
        this.session = session;
        this.fetchedAt = Date.now();
        return session;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  /** Runs `fn` with the current session; on failure, reloads the page once and retries. */
  async run<T>(fn: (session: Session) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.get());
    } catch {
      return fn(await this.get(true));
    }
  }
}

export default class Comcigan {
  private readonly sessions = new SessionManager();

  async searchSchools(schoolName: string): Promise<School[]> {
    const entries = await this.sessions.run(async (session) => {
      const payload = `${session.searchPrefix}l${encodeURIComponent(schoolName)}_${session.suffix}`;
      const text = await post(session, encodeURIComponent(toBase64(payload)));
      const { 학교검색: data } = JSON.parse(text) as { 학교검색: unknown[][] };
      if (!Array.isArray(data)) throw new Error('comcigan: unexpected search response');
      return data.map((entry) => parseSchoolEntry(entry, session));
    });

    return entries.map((data) => new School(this, data));
  }

  private async getRawTimetable(schoolCode: number, nextweek = false): Promise<Timetable[][][][]> {
    const week = nextweek ? 2 : 1;
    const { data, session } = await this.sessions.run(async (session) => {
      const text = await post(session, toBase64(`${session.timetablePrefix}${schoolCode}_0_${week}_${session.suffix}`));
      const end = text.lastIndexOf('}');
      if (end < 0) throw new Error('comcigan: unexpected timetable response');
      const data = JSON.parse(text.slice(0, end + 1)) as ParsedResponse;
      const fields = [session.fields.daily, session.fields.original, session.fields.teachers, session.fields.subjects];
      if (fields.some((field) => !Array.isArray(data[field]))) throw new Error('comcigan: timetable fields not found');
      return { data, session };
    });

    return buildTimetable(data, session);
  }

  async getTimetable(schoolCode: number): Promise<Timetable[][][][]>;
  async getTimetable(schoolCode: number, nextweek: boolean): Promise<Timetable[][][][]>;
  async getTimetable(schoolCode: number, grade: number): Promise<Timetable[][][]>;
  async getTimetable(schoolCode: number, grade: number, nextweek: boolean): Promise<Timetable[][][]>;
  async getTimetable(schoolCode: number, grade: number, cls: number): Promise<Timetable[][]>;
  async getTimetable(schoolCode: number, grade: number, cls: number, nextweek: boolean): Promise<Timetable[][]>;
  async getTimetable(schoolCode: number, grade: number, cls: number, day: Weekday): Promise<Timetable[]>;
  async getTimetable(schoolCode: number, grade: number, cls: number, day: Weekday, nextweek: boolean): Promise<Timetable[]>;
  async getTimetable(schoolCode: number, grade: number, cls: number, day: Weekday, period: number): Promise<Timetable>;
  async getTimetable(schoolCode: number, grade?: number | boolean, cls?: number | boolean, day?: Weekday | boolean, period?: number | boolean): Promise<TimetableResult> {
    const nextweek = typeof grade === 'boolean' ? grade : typeof cls === 'boolean' ? cls : typeof day === 'boolean' ? day : typeof period === 'boolean' ? period : false;
    const raw = await this.getRawTimetable(schoolCode, nextweek);

    if (typeof grade !== 'number') return raw;
    if (typeof cls !== 'number') return raw[grade - 1];
    if (typeof day !== 'number') return raw[grade - 1][cls - 1];
    if (typeof period !== 'number') return raw[grade - 1][cls - 1][day - 1];
    return raw[grade - 1][cls - 1][day - 1][period - 1];
  }
}

// ---------- bootstrap page ----------

async function loadSession(): Promise<Session> {
  const response = await fetch(new URL('/st', BASE_URL), { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`comcigan: bootstrap page returned ${response.status}`);
  const html = new TextDecoder('euc-kr').decode(await response.arrayBuffer());
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0];
  return extractSession(html, cookie);
}

/** Reads the request parameters, keys and field names out of the `/st` page. */
export function extractSession(html: string, cookie = ''): Session {
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
  const js = deobfuscate(scripts);

  const token = required(/__HourRequestToken\s*=\s*'([0-9A-Fa-f]+)'/.exec(html), 'request token')[1];
  const search = required(/var s7='(\d+)l'\+encodeURIComponent\(sc\);\s*return \$\.ajax\(\{\s*url:'\.\/(\d+)'[\s\S]*?btoa\(s7\+'_(\d+)'\)/.exec(js), 'search request');
  const timetable = required(
    /\(sc, ?sc2, ?da1, ?r, ?success\) ?\{\s*var s7=sc\+sc2,s8=s7\+'_'\+da1;\s*return \$\.ajax\(\{\s*url:'\.\/(\d+)'[\s\S]*?btoa\(s8\+'_'\+r\+'_(\d+)'\)/.exec(js),
    'timetable request'
  );
  if (timetable[1] !== search[2] || timetable[2] !== search[3]) throw new Error('comcigan: search and timetable requests disagree');
  const timetablePrefix = required(/\('(\d+_)',\s*storage\.sc,/.exec(js), 'timetable prefix')[1];

  const keyParts = required(/\(\['([0-9a-f]{16})','([0-9a-f]{16})','([0-9a-f]{16})','([0-9a-f]{16})'\]\)/.exec(js), 'AES key').slice(1);
  const keyOrder = required(/return a\[(\d)\]\+a\[(\d)\]\+a\[(\d)\]\+a\[(\d)\]/.exec(js), 'AES key order').slice(1).map(Number);
  const xorKey = required(/String\.fromCharCode\(([\d,]+)\);\s*var \w+=atob\(data\)/.exec(js), 'string key')[1].split(',').map(Number);
  const schoolIndexDivisor = Number(required(/var k=(\d+);var r=Math\.floor\(data\[i\]\[0\]\/k\)\+2;/.exec(js), 'school index divisor')[1]);

  // Field names come from the class timetable renderer:
  //   A=f(자료.X[학년][반][요일][교시]); B=f(자료.Y[학년][반][요일][교시]); ... g(B,A,자료.변경알림)
  // where B is the current (daily) cell and A the original one.
  const cellVars = new Map([...js.matchAll(/(\w+)=\w+\(자료\.(\w+)\[학년\]\[반\]\[요일\]\[교시\]\)/g)].map((m) => [m[1], m[2]]));
  const [dailyVar, originalVar] = required(/\w+\((\w+),(\w+),자료\.변경알림\)/.exec(js), 'cell split call').slice(1);
  const fields = {
    teachers: required(/성명=\w+\(자료\.(\w+)\[th\]\)/.exec(js), 'teacher field')[1],
    subjects: required(/과목명=\w+\(자료\.(\w+)\[sb\]\)/.exec(js), 'subject field')[1],
    daily: required(cellVars.get(dailyVar), 'daily field'),
    original: required(cellVars.get(originalVar), 'original field'),
  };

  return {
    token,
    cookie,
    endpoint: search[2],
    suffix: search[3],
    searchPrefix: search[1],
    timetablePrefix,
    aesKey: Buffer.from(keyOrder.map((i) => keyParts[i]).join(''), 'hex'),
    xorKey,
    schoolIndexDivisor,
    fields,
  };
}

// The page's scripts are wrapped in one or more layers of
//   (function(a,k){ ...String.fromCharCode(parseInt(hex,16)^((k+(j/4)*M)&255))...; (0,eval)(s); })([[plain, chunk], ...], K);
const LAYER_START = /(?:\/\*[^*]*\*\/\s*)?\(function\(a,k\)\{var s='',i,j,b;[\s\S]*?\^\(\(k\+\(j\/4\)\*(\d+)\)&255\)[\s\S]*?\(0,eval\)\(s\);\}\)\(/g;
const LAYER_END = /\]\],(\d+)\);?/g;

export function deobfuscate(source: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    LAYER_START.lastIndex = pos;
    const start = LAYER_START.exec(source);
    if (!start) return out + source.slice(pos);
    out += source.slice(pos, start.index);

    const rest = source.slice(start.index + start[0].length);
    let chunks: [number, string][] | null = null;
    let seed = 0;
    let consumed = 0;
    LAYER_END.lastIndex = 0;
    for (let end = LAYER_END.exec(rest); end; end = LAYER_END.exec(rest)) {
      try {
        chunks = JSON.parse(rest.slice(0, end.index + 2));
        seed = Number(end[1]);
        consumed = end.index + end[0].length;
        break;
      } catch {
        // `]],N)` inside a string literal; keep looking.
      }
    }
    if (!chunks) throw new Error('comcigan: could not read an obfuscated script');

    out += deobfuscate(decodeLayer(chunks, seed, Number(start[1])));
    pos = start.index + start[0].length + consumed;
  }
}

function decodeLayer(chunks: [number, string][], seed: number, step: number): string {
  let s = '';
  for (const [plain, chunk] of chunks) {
    if (plain) {
      s += chunk;
      continue;
    }
    for (let j = 0; j < chunk.length; j += 4) s += String.fromCharCode(parseInt(chunk.slice(j, j + 4), 16) ^ ((seed + (j / 4) * step) & 255));
  }
  return s;
}

// ---------- requests and responses ----------

async function post(session: Session, body: string): Promise<string> {
  const response = await fetch(new URL(`/${session.endpoint}`, BASE_URL), {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT,
      'Content-Type': 'text/plain; charset=UTF-8',
      'X-Hour-Token': session.token,
      Referer: `${BASE_URL}/st`,
      ...(session.cookie ? { Cookie: session.cookie } : {}),
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`comcigan: request returned ${response.status}`);
  return decryptPayload(await response.text(), session.aesKey);
}

/** Decrypts `<prefix>:<iv>:<ciphertext>:<hmac>` (base64, or hex for the `enc1` prefix) after checking its HMAC. */
export function decryptPayload(payload: string, key: Buffer): string {
  const parts = payload.replace(/\0+$/, '').split(':');
  if (parts.length !== 4) throw new Error('comcigan: response is not encrypted data');
  const encoding = parts[0] === 'enc1' ? 'hex' : 'base64';
  const [iv, ciphertext, tag] = parts.slice(1).map((p) => Buffer.from(p, encoding));
  if (iv.length !== 16 || tag.length !== 32 || ciphertext.length === 0 || ciphertext.length % 16 !== 0) throw new Error('comcigan: invalid encrypted data size');

  const expected = createHmac('sha256', createHash('sha256').update(key).digest()).update(parts.slice(0, 3).join(':')).digest();
  if (!timingSafeEqual(expected, tag)) throw new Error('comcigan: response authentication failed');

  const decipher = createDecipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    .toString('utf8')
    .replace(/\0+$/, '');
}

/** Decodes a base64 string XOR-ed with the page's string key, as EUC-KR. */
export function decodeString(value: unknown, xorKey: number[]): string {
  if (typeof value !== 'string' || value === '') return '';
  const bytes = Buffer.from(value, 'base64');
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= xorKey[i % xorKey.length];
  return new TextDecoder('euc-kr').decode(bytes);
}

function parseSchoolEntry(entry: unknown[], session: Session): SchoolData {
  const region = { name: decodeString(entry[1], session.xorKey) };
  const name = decodeString(entry[2], session.xorKey);
  const index = Number(entry[0]);
  // Entries with 0 are informational rows ("없으면 추가 검색하세요") without a school.
  if (!index) return { code: 0, name, region };
  return { code: Number(decodeString(entry[Math.floor(index / session.schoolIndexDivisor) + 2], session.xorKey)), name, region };
}

// ---------- timetable ----------

/** A cell is `subject * 1000 + teacher`, optionally prefixed with `>` when the change flag is on. */
export function parseCell(value: RawCell): { teacher: number; subject: number; marked: boolean } {
  const raw = value === undefined || value === null ? '' : String(value);
  const marked = raw.startsWith('>');
  const code = Number(marked ? raw.slice(1) : raw) || 0;
  return { teacher: code % 1000, subject: Math.floor(code / 1000), marked };
}

/** Teacher names are masked with `*`; the page drops a leading/trailing `*` the same way. */
function teacherName(name: string): string {
  if ((name.includes('*') && !name.startsWith('*') && !name.endsWith('*')) || (name.length === 2 && name[1] === '*')) return name;
  return name.replace('*', '');
}

export function buildTimetable(data: ParsedResponse, session: Session): Timetable[][][][] {
  const { xorKey, fields } = session;
  const teachers = (data[fields.teachers] as unknown[]).map((v) => teacherName(decodeString(v, xorKey)));
  const subjects = (data[fields.subjects] as unknown[]).map((v) => decodeString(v, xorKey));
  const original = data[fields.original] as RawTimetable;
  const now = data[fields.daily] as RawTimetable;
  const separator = typeof data.분리 === 'number' ? data.분리 : 100;
  const changeFlag = data.변경알림 === 1;

  const describe = (value: RawCell) => {
    const { teacher, subject } = parseCell(value);
    if (!teacher) return { subject: '없음', teacher: '없음' };
    return { subject: subjects[subject % separator] || '없음', teacher: teachers[teacher] || '없음' };
  };

  // Index 0 of every level holds a count, not data.
  const items = <T>(level: unknown): T[] => (Array.isArray(level) ? level.slice(1) : []);

  return mergeMap(items<unknown>(now), items<unknown>(original), (gNow, gOrigin) =>
    mergeMap(items<unknown>(gNow), items<unknown>(gOrigin), (cNow, cOrigin) =>
      mergeMap(items<unknown>(cNow), items<unknown>(cOrigin), (dNow, dOrigin) =>
        mergeMap(items<RawCell>(dNow), items<RawCell>(dOrigin), (pNow, pOrigin) => {
          const changed = changeFlag ? parseCell(pNow).marked : String(pNow ?? '') !== String(pOrigin ?? '');
          const { subject, teacher } = describe(pNow);

          if (!changed) return { subject, teacher, changed };
          const before = describe(pOrigin);
          return { subject, teacher, changed, originalSubject: before.subject, originalTeacher: before.teacher };
        })
      )
    )
  );
}

// ---------- helpers ----------

function required<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`comcigan: could not find the ${what} in the bootstrap page`);
  return value;
}

function toBase64(str: string): string {
  return Buffer.from(str).toString('base64');
}

function mergeMap<T, F>(a: T[], b: T[], callbackFn: (a: T, b: T) => F): F[] {
  const result = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) result.push(callbackFn(a[i], b[i]));
  return result;
}
