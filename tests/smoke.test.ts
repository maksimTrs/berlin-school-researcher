// Живые сервисы gdi.berlin.de, эталонные адреса S1–S5, PLZ и район S6–S8 (значения сняты 26.12.2026 на слое esb_2027, пока «(Planung)»: границы утвердили другими — сними заново). Портрет школы проверяет `npm run canary`.
// Коды зон и число адресов — свойства слоя: на другом слое эти тесты пропускаются, идут только проверки без привязки к слою (S9).
// Новый слой — сними значения заново и поменяй SNAPSHOT_LAYER в src/config.ts (`npm run stale` напомнит).
import type { APIRequestContext } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config, newApi, SNAPSHOT_LAYER } from '../src/config.js';
import { catchment, geocode, neighbors, plzZones } from '../src/geo.js';
import { parseAddress } from '../src/schema.js';

const onLayer = it.runIf(config.esbLayer === SNAPSHOT_LAYER);

let api: APIRequestContext;
beforeAll(async () => {
  api = await newApi();
});
afterAll(() => api.dispose());

const resolveOne = async (raw: string) => {
  const cands = await geocode(api, parseAddress(raw));
  expect(cands).toHaveLength(1);
  return { addr: cands[0], c: await catchment(api, cands[0]) };
};

describe('smoke: address → catchment → school', { timeout: 30_000 }, () => {
  onLayer('S1 Ruppiner Straße 47 → 0101 → 01G01 exact, neighbours 01G39/01G38', async () => {
    const { addr, c } = await resolveOne('Ruppiner Straße 47, 10115');
    expect(c).toMatchObject({ esb: '0101', status: 'exact', schools: [{ bsn: '01G01' }] });
    expect((await neighbors(api, addr, c.schools, 2)).map((s) => s.bsn)).toEqual(['01G39', '01G38']);
  });

  it('S2 Kastanienallee 12 without PLZ → 7 candidates', async () => {
    expect(await geocode(api, parseAddress('Kastanienallee 12'))).toHaveLength(7);
  });

  it('S2b Kastanienallee 12 + listing district hint, no PLZ → 1 candidate', async () => {
    const cands = await geocode(api, parseAddress('Kastanienallee 12, Prenzlauer Berg (Prenzlauer Berg)'));
    expect(cands).toHaveLength(1);
    expect(cands[0]).toMatchObject({ plz: '10435', ortsteil: 'Prenzlauer Berg' });
  });

  it('S2c ß/ss spelling: Grossbeerenstrasse 5 finds Großbeerenstraße', async () => {
    const [c] = await geocode(api, parseAddress('Grossbeerenstrasse 5, 12107'));
    expect(c?.street).toBe('Großbeerenstraße');
  });

  it('S3 Kastanienallee 12, 10435 → Prenzlauer Berg (Pankow)', async () => {
    const [c, ...rest] = await geocode(api, parseAddress('Kastanienallee 12, 10435'));
    expect(rest).toHaveLength(0);
    expect(c).toMatchObject({ ortsteil: 'Prenzlauer Berg', bezirk: 'Pankow' });
  });

  onLayer('S4 Feldzeugmeisterstraße 10 → 0111 matched_by_code 01G11, 01K10 candidate', async () => {
    const { c } = await resolveOne('Feldzeugmeisterstraße 10, 10557');
    expect(c.esb).toBe('0111');
    expect(c.status).toBe('matched_by_code');
    expect(c.schools.map((s) => s.bsn)).toEqual(['01G11', '01K10']);
  });

  onLayer('S5 Beusselstraße 44F → 0182 without school → 3 nearest', async () => {
    const { c } = await resolveOne('Beusselstraße 44F, 10553');
    expect(c.esb).toBe('0182');
    expect(c.status).toBe('no_school_in_zone');
    expect(c.schools).toHaveLength(3);
  });
});

describe('smoke: PLZ → zones', { timeout: 30_000 }, () => {
  onLayer('S6 PLZ 10625 → 473 addresses in 4 zones, 0401 (04G01) biggest', async () => {
    const { total, zones } = await plzZones(api, { plz: '10625' });
    expect(total).toBe(473);
    expect(zones.map((z) => [z.esb, z.addresses])).toEqual([
      ['0401', 319],
      ['0404', 67],
      ['0407', 54],
      ['0455', 33],
    ]);
    expect(zones[0]).toMatchObject({ status: 'exact', schools: [{ bsn: '04G01' }] });
  });

  onLayer('S7 Schivelbeiner Str., 10439 → street split: 1–22 in 0314, 23–49 in 0311', async () => {
    const { total, zones } = await plzZones(api, { plz: '10439', street: 'Schivelbeiner Str.' });
    expect(total).toBe(49);
    expect(zones.map((z) => [z.esb, z.schools[0].bsn, z.streets[0].houses[0], z.streets[0].houses.at(-1)])).toEqual([
      ['0311', '03G11', '23', '49'],
      ['0314', '03G14', '1', '22'],
    ]);
  });

  onLayer('S8 Ortsteil Friedenau → 1506 addresses in 4 zones; 0799 is the joint zone of 07G40 and 07G06 (esbOverrides)', async () => {
    const { total, zones } = await plzZones(api, { ortsteil: 'Friedenau' });
    expect(total).toBe(1506);
    expect(zones.map((z) => [z.esb, z.addresses])).toEqual([
      ['0717', 734],
      ['0716', 535],
      ['0715', 191],
      ['0799', 46],
    ]);
    expect(zones[3].status).toBe('joint');
    expect(zones[3].schools.map((s) => s.bsn).sort()).toEqual(['07G06', '07G40']);
    expect(zones[0].plzs[0]).toEqual({ plz: '12161', addresses: 541 });
  });
});

describe('smoke: any zone layer', { timeout: 30_000 }, () => {
  it('S9 address → zone of the current layer with a school; PLZ 10625 → zones by share, every address counted once', async () => {
    const { c } = await resolveOne('Ruppiner Straße 47, 10115');
    expect(c.esb).toMatch(/^\d{4}$/);
    expect(c.schools.length).toBeGreaterThan(0);
    const { total, zones } = await plzZones(api, { plz: '10625' });
    expect(total).toBeGreaterThan(0);
    expect(zones.map((z) => z.addresses)).toEqual([...zones.map((z) => z.addresses)].sort((a, b) => b - a));
    expect(zones.reduce((n, z) => n + z.addresses, 0)).toBeLessThanOrEqual(total);
  });
});
