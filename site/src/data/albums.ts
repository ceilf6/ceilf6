import type { GalleryImage } from "./awards";
import raw from "./albums.json";

export type AlbumPhoto = GalleryImage;

export const albums: AlbumPhoto[] = raw;
