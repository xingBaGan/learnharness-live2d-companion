/** Separate lazy-loaded ESM chunk for PixiJS v7 + pixi-live2d-display-lipsyncpatch.
 *  Loaded dynamically ONLY when the learner switches to Cubism mode and provides
 *  a valid `.model3.json` + `live2dcubismcore.min.js`. */
import * as PIXI from "pixi.js";
import { Live2DModel } from "pixi-live2d-display-lipsyncpatch/cubism4";

export { PIXI, Live2DModel };
