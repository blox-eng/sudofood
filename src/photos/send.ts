// What one send of photos may hold, the same for the Worker and for the recipe page's script
// (site/step-photos.ts), which says so before a phone uploads for nothing.
export const photoTypes = ["image/jpeg", "image/png", "image/webp"] as const;
export const maxPhotos = 10;
// PHOTO_MAX_BYTES, which the Worker holds every photo to.
export const maxPhotoBytes = 5 * 1024 * 1024;
// One send is parsed in memory, and a Worker holds 128 MB: 20 MB keeps the form and a photo's copies well inside it.
// add_photo holds no more of a call's photos.
export const maxSend = 20 * 1024 * 1024;

export const photoTooBig = "That photo is over 5 MB. Choose a smaller one.";
export const tooMuchSent = "This send is over 20 MB. Send fewer photos at once.";
export const tooManySent = `Send at most ${maxPhotos} photos at once.`;
