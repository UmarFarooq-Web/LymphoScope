const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const ort = require("onnxruntime-node");

const MODEL_DIR = path.join(__dirname, "..", "model");
const MODEL_PATH = path.join(MODEL_DIR, "model.onnx");
const SETTINGS_PATH = path.join(MODEL_DIR, "settings.json");

// Reference CIE L*a*b* statistics computed from Camelyon17-WILDS training hospitals
const CAMELYON17_LAB_REF = {
  mean: [59.563, 24.462, -13.097],
  std: [17.799, 8.267, 7.625],
};

let sessionPromise = null;
let cachedSettings = null;

function getSettings() {
  if (!cachedSettings) {
    cachedSettings = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf-8"));
  }
  return cachedSettings;
}

async function getSession() {
  if (!sessionPromise) {
    sessionPromise = ort.InferenceSession.create(MODEL_PATH, {
      executionProviders: ["cpu"],
    });
  }
  return sessionPromise;
}

function rgbToLab(r, g, b) {
  let sr = r / 255;
  let sg = g / 255;
  let sb = b / 255;
  sr = sr > 0.04045 ? Math.pow((sr + 0.055) / 1.055, 2.4) : sr / 12.92;
  sg = sg > 0.04045 ? Math.pow((sg + 0.055) / 1.055, 2.4) : sg / 12.92;
  sb = sb > 0.04045 ? Math.pow((sb + 0.055) / 1.055, 2.4) : sb / 12.92;

  let x = (sr * 0.4124564 + sg * 0.3575761 + sb * 0.1804375) / 0.95047;
  let y = (sr * 0.2126729 + sg * 0.7151522 + sb * 0.072175) / 1.0;
  let z = (sr * 0.0193339 + sg * 0.119192 + sb * 0.9503041) / 1.08883;

  x = x > 0.008856 ? Math.cbrt(x) : 7.787 * x + 16 / 116;
  y = y > 0.008856 ? Math.cbrt(y) : 7.787 * y + 16 / 116;
  z = z > 0.008856 ? Math.cbrt(z) : 7.787 * z + 16 / 116;

  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function labToRgb(L, a, b) {
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;

  const finv = (t) => (t * t * t > 0.008856 ? t * t * t : (t - 16 / 116) / 7.787);
  const x = finv(fx) * 0.95047;
  const y = finv(fy) * 1.0;
  const z = finv(fz) * 1.08883;

  let sr = x * 3.2404542 + y * -1.5371385 + z * -0.4985314;
  let sg = x * -0.969266 + y * 1.8760108 + z * 0.041556;
  let sb = x * 0.0556434 + y * -0.2040259 + z * 1.0572252;

  const gamma = (c) => {
    const clamped = Math.max(0, Math.min(1, c));
    return clamped > 0.0031308
      ? 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055
      : 12.92 * clamped;
  };

  return [
    Math.round(gamma(sr) * 255),
    Math.round(gamma(sg) * 255),
    Math.round(gamma(sb) * 255),
  ];
}

/**
 * Applies Reinhard stain normalization in CIE L*a*b* space using tissue pixels only,
 * matching the Camelyon17-WILDS reference stain distribution while preserving white background.
 */
function reinhardStainNormalize(rgbBuffer) {
  const sum = [0, 0, 0];
  const sumSq = [0, 0, 0];
  let count = 0;

  for (let i = 0; i < rgbBuffer.length; i += 3) {
    const brightness = (rgbBuffer[i] + rgbBuffer[i + 1] + rgbBuffer[i + 2]) / 3;
    if (brightness > 225) continue;
    const [L, a, b] = rgbToLab(rgbBuffer[i], rgbBuffer[i + 1], rgbBuffer[i + 2]);
    sum[0] += L;
    sum[1] += a;
    sum[2] += b;
    sumSq[0] += L * L;
    sumSq[1] += a * a;
    sumSq[2] += b * b;
    count++;
  }

  if (count < 64) {
    return Buffer.from(rgbBuffer);
  }

  const srcMean = sum.map((s) => s / count);
  const srcStd = sumSq.map((sq, idx) =>
    Math.max(1e-3, Math.sqrt(Math.max(0, sq / count - srcMean[idx] * srcMean[idx])))
  );

  const out = Buffer.allocUnsafe(rgbBuffer.length);
  for (let i = 0; i < rgbBuffer.length; i += 3) {
    const r = rgbBuffer[i];
    const g = rgbBuffer[i + 1];
    const b = rgbBuffer[i + 2];
    const brightness = (r + g + b) / 3;

    if (brightness > 235) {
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      continue;
    }

    const [L, a, labB] = rgbToLab(r, g, b);
    const nL = ((L - srcMean[0]) / srcStd[0]) * CAMELYON17_LAB_REF.std[0] + CAMELYON17_LAB_REF.mean[0];
    const na = ((a - srcMean[1]) / srcStd[1]) * CAMELYON17_LAB_REF.std[1] + CAMELYON17_LAB_REF.mean[1];
    const nb = ((labB - srcMean[2]) / srcStd[2]) * CAMELYON17_LAB_REF.std[2] + CAMELYON17_LAB_REF.mean[2];
    const [nr, ng, nbRgb] = labToRgb(nL, na, nb);

    out[i] = nr;
    out[i + 1] = ng;
    out[i + 2] = nbRgb;
  }

  return out;
}

/**
 * Checks whether a 96x96 RGB patch is predominantly empty white glass background.
 * Returns { isTissue, meanBrightness, tissueRatio }.
 */
function inspectPatchTissue(rgbBuffer, imgWidth, startX, startY, patchSize) {
  let sumBrightness = 0;
  let tissuePixels = 0;
  const totalPixels = patchSize * patchSize;

  for (let dy = 0; dy < patchSize; dy++) {
    const rowOffset = ((startY + dy) * imgWidth + startX) * 3;
    for (let dx = 0; dx < patchSize; dx++) {
      const idx = rowOffset + dx * 3;
      const r = rgbBuffer[idx];
      const g = rgbBuffer[idx + 1];
      const b = rgbBuffer[idx + 2];
      const brightness = (r + g + b) / 3;
      sumBrightness += brightness;
      if (brightness < 220) {
        tissuePixels++;
      }
    }
  }

  const meanBrightness = sumBrightness / totalPixels;
  const tissueRatio = tissuePixels / totalPixels;
  const isTissue = !(meanBrightness > 235 && tissueRatio < 0.05);
  return { isTissue, meanBrightness, tissueRatio };
}

/**
 * Converts a 96x96 region from raw RGB buffer into a normalized [1, 3, 96, 96] float32 tensor.
 */
function extractPatchTensor(rgbBuffer, imgWidth, startX, startY, patchSize, mean, std) {
  const area = patchSize * patchSize;
  const tensor = new Float32Array(3 * area);

  for (let dy = 0; dy < patchSize; dy++) {
    const rowOffset = ((startY + dy) * imgWidth + startX) * 3;
    const outRow = dy * patchSize;
    for (let dx = 0; dx < patchSize; dx++) {
      const srcIdx = rowOffset + dx * 3;
      const dstIdx = outRow + dx;
      tensor[dstIdx] = (rgbBuffer[srcIdx] / 255 - mean[0]) / std[0];
      tensor[area + dstIdx] = (rgbBuffer[srcIdx + 1] / 255 - mean[1]) / std[1];
      tensor[2 * area + dstIdx] = (rgbBuffer[srcIdx + 2] / 255 - mean[2]) / std[2];
    }
  }

  return new ort.Tensor("float32", tensor, [1, 3, patchSize, patchSize]);
}

/**
 * Maps a probability in [0, 1] to an RGBA color for the heatmap overlay.
 */
function probabilityToRgba(prob) {
  if (prob < 0.15) {
    return [0, 0, 0, 0];
  }
  if (prob < 0.5) {
    const t = (prob - 0.15) / 0.35;
    return [245, 158, 11, Math.round(35 + t * 90)];
  }
  const t = Math.min(1, (prob - 0.5) / 0.5);
  const r = Math.round(239 - t * 35);
  const g = Math.round(68 - t * 50);
  const b = Math.round(68 - t * 45);
  const a = Math.round(135 + t * 85);
  return [r, g, b, a];
}

/**
 * Estimates the number of tumor cells inside tumor-positive regions using
 * dark hematoxylin-stained nuclear area and connected nuclear components.
 */
function estimateTumorCells(rgbBuffer, width, height, grid, rows, cols, patchSize, effectiveMicronsPerPixel, threshold) {
  const tumorMask = new Uint8Array(width * height);
  let hasTumor = false;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cell = grid[r][c];
      if (!cell.isTissue || cell.prob < threshold) continue;
      hasTumor = true;
      for (let dy = 0; dy < patchSize; dy++) {
        const rowOffset = (cell.y + dy) * width + cell.x;
        for (let dx = 0; dx < patchSize; dx++) {
          tumorMask[rowOffset + dx] = 1;
        }
      }
    }
  }

  if (!hasTumor) return 0;

  // Identify dark hematoxylin nuclear pixels inside tumor-positive regions
  const nucleiMask = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    if (!tumorMask[i]) continue;
    const r = rgbBuffer[i * 3];
    const g = rgbBuffer[i * 3 + 1];
    const b = rgbBuffer[i * 3 + 2];
    const brightness = (r + g + b) / 3;
    // Hematoxylin nuclei are dark and relatively blue/purple compared to pink eosin cytoplasm
    if (brightness < 145 && g <= b + 8) {
      nucleiMask[i] = 1;
    }
  }

  const visited = new Uint8Array(width * height);
  const pixelAreaUm2 = effectiveMicronsPerPixel * effectiveMicronsPerPixel;
  const avgTumorNucleusUm2 = 85;
  const minBlobAreaUm2 = 12;
  let totalCells = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const startIdx = y * width + x;
      if (!nucleiMask[startIdx] || visited[startIdx]) continue;

      const queue = [startIdx];
      visited[startIdx] = 1;
      let blobPixels = 0;

      while (queue.length > 0) {
        const idx = queue.pop();
        blobPixels++;
        const cy = Math.floor(idx / width);
        const cx = idx - cy * width;

        const neighbors = [
          cy > 0 ? idx - width : -1,
          cy < height - 1 ? idx + width : -1,
          cx > 0 ? idx - 1 : -1,
          cx < width - 1 ? idx + 1 : -1,
        ];
        for (const nIdx of neighbors) {
          if (nIdx >= 0 && nucleiMask[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue.push(nIdx);
          }
        }
      }

      const blobAreaUm2 = blobPixels * pixelAreaUm2;
      if (blobAreaUm2 >= minBlobAreaUm2) {
        totalCells += Math.max(1, Math.round(blobAreaUm2 / avgTumorNucleusUm2));
      }
    }
  }

  return totalCells;
}

/**
 * Finds 8-connected components of positive patches and computes physical tumor dimensions
 * and AJCC/TNM metastasis stage using both deposit size and estimated tumor cell count.
 */
function computeMetastasisStaging(
  grid,
  rows,
  cols,
  patchSize,
  stride,
  effectiveMicronsPerPixel,
  threshold,
  estimatedTumorCells
) {
  const visited = Array.from({ length: rows }, () => new Uint8Array(cols));
  const deposits = [];
  let positivePatchCount = 0;

  const dirs = [
    [-1, -1], [-1, 0], [-1, 1],
    [0, -1],           [0, 1],
    [1, -1],  [1, 0],  [1, 1],
  ];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cell = grid[r][c];
      if (!cell.isTissue || cell.prob < threshold) continue;
      positivePatchCount++;
      if (visited[r][c]) continue;

      const queue = [[r, c]];
      visited[r][c] = 1;
      let minR = r, maxR = r, minC = c, maxC = c;
      let patchCount = 0;
      let maxProb = 0;
      let probSum = 0;

      while (queue.length > 0) {
        const [cr, cc] = queue.shift();
        const cur = grid[cr][cc];
        patchCount++;
        probSum += cur.prob;
        if (cur.prob > maxProb) maxProb = cur.prob;
        if (cr < minR) minR = cr;
        if (cr > maxR) maxR = cr;
        if (cc < minC) minC = cc;
        if (cc > maxC) maxC = cc;

        for (const [dr, dc] of dirs) {
          const nr = cr + dr;
          const nc = cc + dc;
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
          if (visited[nr][nc]) continue;
          const neighbor = grid[nr][nc];
          if (neighbor.isTissue && neighbor.prob >= threshold) {
            visited[nr][nc] = 1;
            queue.push([nr, nc]);
          }
        }
      }

      const spanXPx = (maxC - minC) * stride + patchSize;
      const spanYPx = (maxR - minR) * stride + patchSize;
      const diameterPx = Math.max(spanXPx, spanYPx);
      const diameterMm = (diameterPx * effectiveMicronsPerPixel) / 1000;
      const cellStepPx = stride;
      const areaMm2 = patchCount * Math.pow((cellStepPx * effectiveMicronsPerPixel) / 1000, 2);

      deposits.push({
        id: deposits.length + 1,
        patchCount,
        diameterPx: Math.round(diameterPx),
        diameterMm: Number(diameterMm.toFixed(4)),
        areaMm2: Number(areaMm2.toFixed(5)),
        maxProb: Number(maxProb.toFixed(4)),
        meanProb: Number((probSum / patchCount).toFixed(4)),
        bounds: { minR, maxR, minC, maxC },
      });
    }
  }

  deposits.sort((a, b) => b.diameterMm - a.diameterMm);
  const maxDiameterMm = deposits.length > 0 ? deposits[0].diameterMm : 0;
  const totalTumorAreaMm2 = Number(
    deposits.reduce((acc, d) => acc + d.areaMm2, 0).toFixed(5)
  );

  let stage = "Negative";
  let pNStage = "pN0";
  let stageDescription = "No metastatic tumor cells identified in the lymph node.";
  if (deposits.length > 0) {
    if (maxDiameterMm > 2.0) {
      stage = "Macrometastasis";
      pNStage = "pN1a+";
      stageDescription = "Macrometastasis (largest deposit > 2.0 mm).";
    } else if (maxDiameterMm > 0.2) {
      stage = "Micrometastasis";
      pNStage = "pN1mi";
      stageDescription = "Micrometastasis (largest deposit > 0.2 mm and <= 2.0 mm).";
    } else if (estimatedTumorCells > 200) {
      stage = "Micrometastasis";
      pNStage = "pN1mi";
      stageDescription = `Micrometastasis (dispersed foci totaling ~${estimatedTumorCells} tumor cells > 200).`;
    } else {
      stage = "ITC";
      pNStage = "pN0(i+)";
      stageDescription = `Isolated Tumor Cells (deposit <= 0.2 mm and ~${estimatedTumorCells} tumor cells <= 200).`;
    }
  }

  return {
    stage,
    pNStage,
    stageDescription,
    depositCount: deposits.length,
    positivePatchCount,
    estimatedTumorCells,
    maxDiameterMm,
    totalTumorAreaMm2,
    deposits: deposits.slice(0, 20),
  };
}

/**
 * Full LymphoScope analysis pipeline for an uploaded image buffer:
 * decode -> patch -> background filter -> ONNX inference -> heatmap -> staging.
 */
async function analyzeImage(imageBuffer, options = {}) {
  const startTime = Date.now();
  const settings = getSettings();
  const session = await getSession();

  const patchSize = settings.input.size; // 96
  const mean = settings.input.mean;
  const std = settings.input.std;
  const temperature = settings.temperature;
  const referralAbsLogit = settings.referral_abs_logit;

  const micronsPerPixel = Math.max(0.05, Number(options.micronsPerPixel) || 0.243);
  const threshold = Math.min(0.95, Math.max(0.05, Number(options.threshold) || 0.5));

  const meta = await sharp(imageBuffer).metadata();
  const origW = meta.width;
  const origH = meta.height;

  // Limit working dimensions so very large images finish quickly without OOM
  const MAX_WORK_DIM = 2400;
  let workW = origW;
  let workH = origH;
  let scaleFactor = 1;

  if (Math.max(origW, origH) > MAX_WORK_DIM) {
    scaleFactor = MAX_WORK_DIM / Math.max(origW, origH);
    workW = Math.max(patchSize, Math.round(origW * scaleFactor));
    workH = Math.max(patchSize, Math.round(origH * scaleFactor));
  }

  // Ensure image is at least patchSize x patchSize
  if (workW < patchSize || workH < patchSize) {
    const upScale = Math.max(patchSize / workW, patchSize / workH);
    workW = Math.round(workW * upScale);
    workH = Math.round(workH * upScale);
    scaleFactor *= upScale;
  }

  const effectiveMicronsPerPixel = micronsPerPixel / scaleFactor;

  const { data: rawRgbBuffer, info } = await sharp(imageBuffer)
    .resize(workW, workH, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width;
  const height = info.height;
  const applyStainNorm = options.stainNormalize !== false;
  const rgbBuffer = applyStainNorm ? reinhardStainNormalize(rawRgbBuffer) : rawRgbBuffer;

  // Choose stride: overlapping (48px) for small images, non-overlapping (96px) for larger ones
  const requestedStride = Number(options.stride);
  let stride = requestedStride && requestedStride > 0
    ? requestedStride
    : (width <= 512 && height <= 512 ? 48 : 96);

  const buildPositions = (totalLen, pSize, step) => {
    if (totalLen <= pSize) return [0];
    const pos = [];
    for (let p = 0; p <= totalLen - pSize; p += step) {
      pos.push(p);
    }
    if (pos[pos.length - 1] < totalLen - pSize) {
      pos.push(totalLen - pSize);
    }
    return pos;
  };

  let xPositions = buildPositions(width, patchSize, stride);
  let yPositions = buildPositions(height, patchSize, stride);
  while (xPositions.length * yPositions.length > 1600 && stride < patchSize * 2) {
    stride += 24;
    xPositions = buildPositions(width, patchSize, stride);
    yPositions = buildPositions(height, patchSize, stride);
  }

  const cols = xPositions.length;
  const rows = yPositions.length;

  const grid = Array.from({ length: rows }, () => new Array(cols));
  let tissuePatchCount = 0;
  let backgroundPatchCount = 0;
  let uncertainPatchCount = 0;
  let maxProb = 0;
  let probSum = 0;
  let singlePatchCam = null;

  for (let r = 0; r < rows; r++) {
    const y = yPositions[r];
    for (let c = 0; c < cols; c++) {
      const x = xPositions[c];
      const { isTissue } = inspectPatchTissue(rgbBuffer, width, x, y, patchSize);

      if (!isTissue) {
        backgroundPatchCount++;
        grid[r][c] = { x, y, isTissue: false, prob: 0, z: -10, referred: false };
        continue;
      }

      tissuePatchCount++;
      const inputTensor = extractPatchTensor(rgbBuffer, width, x, y, patchSize, mean, std);
      const output = await session.run({ image: inputTensor });
      const z = Number(output.z.data[0]);
      const prob = 1 / (1 + Math.exp(-z / temperature));
      const referred = Math.abs(z) < referralAbsLogit;

      if (referred) uncertainPatchCount++;
      if (prob > maxProb) maxProb = prob;
      probSum += prob;

      if (rows === 1 && cols === 1 && output.cam) {
        singlePatchCam = Array.from(output.cam.data);
      }

      grid[r][c] = { x, y, isTissue: true, prob, z, referred };
    }
  }

  // Build pixel-aligned heatmap RGBA buffer at exact working resolution (width x height)
  let hmW = width;
  let hmH = height;
  let hmRgba;

  if (singlePatchCam && singlePatchCam.length === 9) {
    hmW = 3;
    hmH = 3;
    hmRgba = Buffer.alloc(3 * 3 * 4);
    const camMax = Math.max(...singlePatchCam, 1e-6);
    const baseProb = grid[0][0].prob;
    for (let i = 0; i < 9; i++) {
      const normCam = Math.max(0, singlePatchCam[i]) / camMax;
      const cellProb = baseProb * (0.35 + 0.65 * normCam);
      const [r, g, b, a] = probabilityToRgba(cellProb);
      hmRgba[i * 4] = r;
      hmRgba[i * 4 + 1] = g;
      hmRgba[i * 4 + 2] = b;
      hmRgba[i * 4 + 3] = a;
    }
  } else {
    // Center-weighted 96x96 kernel (Camelyon17 labels correspond to the center 32x32 region)
    const patchWeights = new Float32Array(patchSize * patchSize);
    const half = (patchSize - 1) / 2;
    for (let dy = 0; dy < patchSize; dy++) {
      const wy = 0.25 + 0.75 * Math.cos(((dy - half) / half) * (Math.PI / 2));
      for (let dx = 0; dx < patchSize; dx++) {
        const wx = 0.25 + 0.75 * Math.cos(((dx - half) / half) * (Math.PI / 2));
        patchWeights[dy * patchSize + dx] = wx * wy;
      }
    }

    const probAccum = new Float32Array(width * height);
    const weightAccum = new Float32Array(width * height);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const cell = grid[r][c];
        const cellProb = cell.isTissue ? cell.prob : 0;
        for (let dy = 0; dy < patchSize; dy++) {
          const rowOut = (cell.y + dy) * width + cell.x;
          const wRow = dy * patchSize;
          for (let dx = 0; dx < patchSize; dx++) {
            const w = patchWeights[wRow + dx];
            probAccum[rowOut + dx] += cellProb * w;
            weightAccum[rowOut + dx] += w;
          }
        }
      }
    }

    hmRgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const brightness = (rgbBuffer[i * 3] + rgbBuffer[i * 3 + 1] + rgbBuffer[i * 3 + 2]) / 3;
      if (brightness > 232 || weightAccum[i] === 0) {
        hmRgba[i * 4 + 3] = 0;
        continue;
      }
      const p = probAccum[i] / weightAccum[i];
      const [cr, cg, cb, ca] = probabilityToRgba(p);
      hmRgba[i * 4] = cr;
      hmRgba[i * 4 + 1] = cg;
      hmRgba[i * 4 + 2] = cb;
      hmRgba[i * 4 + 3] = ca;
    }
  }

  // Display dimensions (upscale tiny 96x96 patches to 384x384 for crisp viewing)
  const displayW = Math.max(384, width);
  const displayH = Math.round((displayW / width) * height);

  const originalPng = await sharp(rawRgbBuffer, {
    raw: { width, height, channels: 3 },
  })
    .resize(displayW, displayH, { kernel: "lanczos3" })
    .png()
    .toBuffer();

  const normalizedPng = await sharp(rgbBuffer, {
    raw: { width, height, channels: 3 },
  })
    .resize(displayW, displayH, { kernel: "lanczos3" })
    .png()
    .toBuffer();

  const heatmapOverlayPng = await sharp(hmRgba, {
    raw: { width: hmW, height: hmH, channels: 4 },
  })
    .resize(displayW, displayH, { kernel: hmW === 3 ? "cubic" : "lanczos3" })
    .png()
    .toBuffer();

  const blendedPng = await sharp(normalizedPng)
    .composite([{ input: heatmapOverlayPng, blend: "over" }])
    .png()
    .toBuffer();

  const estimatedTumorCells = estimateTumorCells(
    rgbBuffer,
    width,
    height,
    grid,
    rows,
    cols,
    patchSize,
    effectiveMicronsPerPixel,
    threshold
  );

  const staging = computeMetastasisStaging(
    grid,
    rows,
    cols,
    patchSize,
    stride,
    effectiveMicronsPerPixel,
    threshold,
    estimatedTumorCells
  );

  const elapsedMs = Date.now() - startTime;

  return {
    model: {
      architecture: "DenseNet-121 (Camelyon17-WILDS, HED stain augmentation)",
      patchSize,
      temperature,
      threshold,
      stainNormalized: applyStainNorm,
    },
    image: {
      originalWidth: origW,
      originalHeight: origH,
      analyzedWidth: width,
      analyzedHeight: height,
      displayWidth: displayW,
      displayHeight: displayH,
      micronsPerPixel,
      effectiveMicronsPerPixel: Number(effectiveMicronsPerPixel.toFixed(4)),
    },
    patches: {
      total: rows * cols,
      rows,
      cols,
      stride,
      tissue: tissuePatchCount,
      backgroundSkipped: backgroundPatchCount,
      uncertainReferred: uncertainPatchCount,
      maxTumorProb: Number(maxProb.toFixed(4)),
      meanTumorProb: tissuePatchCount > 0 ? Number((probSum / tissuePatchCount).toFixed(4)) : 0,
    },
    staging,
    til: {
      status: "pending",
      note: "TIL / Lymphocyte scoring module awaits Model 2 (TIGER U-Net).",
    },
    visuals: {
      originalDataUrl: `data:image/png;base64,${originalPng.toString("base64")}`,
      normalizedDataUrl: `data:image/png;base64,${normalizedPng.toString("base64")}`,
      heatmapDataUrl: `data:image/png;base64,${heatmapOverlayPng.toString("base64")}`,
      blendedDataUrl: `data:image/png;base64,${blendedPng.toString("base64")}`,
    },
    elapsedMs,
  };
}

module.exports = {
  analyzeImage,
  getSession,
  getSettings,
};
