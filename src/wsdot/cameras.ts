import type { Camera } from '../core/models.ts';

export const CAMERAS_URL = 'https://wsdot.wa.gov/Traffic/api/HighwayCameras/HighwayCamerasREST.svc/GetCamerasAsJson';

/** One camera from WSDOT's Highway Cameras API, with only the fields used here */
export interface WsdotCamera {
  CameraID: number;
  Title?: string | null;
  ImageURL?: string | null;
  IsActive?: boolean;
  CameraLocation?: {
    RoadName?: string | null;
    /** Rounded to a whole number, so the title's milepost is used when it has one */
    MilePost?: number | null;
    Latitude?: number | null;
    Longitude?: number | null;
  } | null;
}

/** Where the express lanes run: Yesler Way downtown to Northgate */
export const CORRIDOR = { road: 'I-5', from: 164.9, to: 172.7 };

/** The working cameras along the express lanes, south to north */
export function corridorCameras(list: WsdotCamera[]): Camera[] {
  const cameras = list.flatMap((c): Camera[] => {
    const loc = c.CameraLocation;
    if (loc?.RoadName !== CORRIDOR.road || c.IsActive === false || !c.ImageURL) return [];
    // Titles look like "I-5 at MP 168: Roanoke St Express Lanes" or "I-5 @ MP 150.31: S 216th St"
    const m = /^.*?(?:\bat|@) MP ([\d.]+):\s*(.+)$/.exec(c.Title ?? '');
    const milepost = m ? Number(m[1]) : loc.MilePost;
    if (typeof milepost !== 'number' || !(milepost >= CORRIDOR.from && milepost <= CORRIDOR.to)) return [];
    if (typeof loc.Latitude !== 'number' || typeof loc.Longitude !== 'number') return [];
    const name = (m?.[2] ?? c.Title ?? `MP ${milepost}`).trim();
    return [
      {
        id: c.CameraID,
        name,
        milepost,
        express: /express/i.test(name),
        lat: loc.Latitude,
        lon: loc.Longitude,
        image: c.ImageURL,
      },
    ];
  });
  return cameras.sort((a, b) => a.milepost - b.milepost || a.id - b.id);
}
