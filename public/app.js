const fileInput = document.getElementById("fileInput");
const dropzone = document.getElementById("dropzone");
const fileLabel = document.getElementById("fileLabel");
const magnificationEl = document.getElementById("magnification");
const thresholdEl = document.getElementById("threshold");
const thresholdVal = document.getElementById("thresholdVal");
const stainNormalizeEl = document.getElementById("stainNormalize");
const analyzeBtn = document.getElementById("analyzeBtn");
const modelStatus = document.getElementById("modelStatus");

const stageBadge = document.getElementById("stageBadge");
const stageDesc = document.getElementById("stageDesc");
const elapsedBadge = document.getElementById("elapsedBadge");
const kpiDiameter = document.getElementById("kpiDiameter");
const kpiCells = document.getElementById("kpiCells");
const kpiArea = document.getElementById("kpiArea");
const kpiPosPatches = document.getElementById("kpiPosPatches");

const emptyState = document.getElementById("emptyState");
const imageStack = document.getElementById("imageStack");
const originalImg = document.getElementById("originalImg");
const heatmapImg = document.getElementById("heatmapImg");
const loader = document.getElementById("loader");
const toggleHeatmap = document.getElementById("toggleHeatmap");
const heatmapOpacity = document.getElementById("heatmapOpacity");
const downloadBtn = document.getElementById("downloadBtn");
const downloadNormBtn = document.getElementById("downloadNormBtn");
const baseLayerBtns = document.querySelectorAll("#baseLayerSwitch .seg-btn");

const patchStats = document.getElementById("patchStats");
const depositsSection = document.getElementById("depositsSection");
const depositsBody = document.getElementById("depositsBody");

let selectedFile = null;
let currentVisuals = null;
let activeLayer = "normalized";

baseLayerBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    activeLayer = btn.dataset.layer;
    baseLayerBtns.forEach((b) => b.classList.toggle("active", b === btn));
    if (currentVisuals) {
      originalImg.src =
        activeLayer === "normalized"
          ? currentVisuals.normalizedDataUrl
          : currentVisuals.originalDataUrl;
    }
  });
});

thresholdEl.addEventListener("input", () => {
  thresholdVal.textContent = Number(thresholdEl.value).toFixed(2);
});

toggleHeatmap.addEventListener("change", updateHeatmapVisibility);
heatmapOpacity.addEventListener("input", updateHeatmapVisibility);

function updateHeatmapVisibility() {
  heatmapImg.style.opacity = toggleHeatmap.checked ? heatmapOpacity.value : "0";
}

function setSelectedFile(file) {
  selectedFile = file;
  fileLabel.innerHTML = `<strong>${file.name}</strong><br /><span>${(file.size / 1024).toFixed(1)} KB</span>`;
  analyzeBtn.disabled = false;
}

fileInput.addEventListener("change", (e) => {
  if (e.target.files[0]) setSelectedFile(e.target.files[0]);
});

dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("dragover");
});

dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));

dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  if (e.dataTransfer.files[0]) {
    setSelectedFile(e.dataTransfer.files[0]);
    runAnalysis();
  }
});

analyzeBtn.addEventListener("click", () => runAnalysis());

function stageClass(stage) {
  switch (stage) {
    case "Negative": return "stage-negative";
    case "ITC": return "stage-itc";
    case "Micrometastasis": return "stage-micro";
    case "Macrometastasis": return "stage-macro";
    default: return "stage-neutral";
  }
}

async function runAnalysis() {
  if (!selectedFile) return;

  loader.classList.remove("hidden");
  analyzeBtn.disabled = true;

  try {
    const form = new FormData();
    form.append("image", selectedFile);
    form.append("micronsPerPixel", magnificationEl.value);
    form.append("threshold", thresholdEl.value);
    form.append("stainNormalize", String(stainNormalizeEl.checked));
    const response = await fetch("/api/analyze", { method: "POST", body: form });

    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Analysis failed");
    renderResults(data);
  } catch (err) {
    stageBadge.className = "stage-badge stage-macro";
    stageBadge.textContent = "Error";
    stageDesc.textContent = err.message;
  } finally {
    loader.classList.add("hidden");
    analyzeBtn.disabled = !selectedFile;
  }
}

function renderResults(data) {
  const { staging, patches, visuals, image, elapsedMs } = data;

  stageBadge.className = `stage-badge ${stageClass(staging.stage)}`;
  stageBadge.textContent = `${staging.stage} (${staging.pNStage})`;
  stageDesc.textContent = staging.stageDescription;
  elapsedBadge.textContent = `${elapsedMs} ms • ${image.originalWidth}×${image.originalHeight}px`;

  kpiDiameter.textContent = `${staging.maxDiameterMm.toFixed(3)} mm`;
  kpiCells.textContent = `~${staging.estimatedTumorCells}`;
  kpiArea.textContent = `${staging.totalTumorAreaMm2.toFixed(4)} mm²`;
  kpiPosPatches.textContent = `${staging.positivePatchCount} / ${patches.tissue} (${(patches.maxTumorProb * 100).toFixed(0)}%)`;

  emptyState.classList.add("hidden");
  imageStack.classList.remove("hidden");
  currentVisuals = visuals;
  originalImg.src =
    activeLayer === "normalized" ? visuals.normalizedDataUrl : visuals.originalDataUrl;
  heatmapImg.src = visuals.heatmapDataUrl;
  updateHeatmapVisibility();

  downloadNormBtn.href = visuals.normalizedDataUrl;
  downloadNormBtn.classList.remove("disabled");
  downloadBtn.href = visuals.blendedDataUrl;
  downloadBtn.classList.remove("disabled");

  patchStats.innerHTML = `
    <div><span>Grid Size</span><strong>${patches.cols} × ${patches.rows} (stride ${patches.stride}px)</strong></div>
    <div><span>Tissue Patches</span><strong>${patches.tissue}</strong></div>
    <div><span>Background Skipped</span><strong>${patches.backgroundSkipped}</strong></div>
    <div><span>Uncertain (Referred)</span><strong>${patches.uncertainReferred}</strong></div>
  `;

  if (staging.deposits && staging.deposits.length > 0) {
    depositsSection.classList.remove("hidden");
    depositsBody.innerHTML = staging.deposits
      .map(
        (d) => `
        <tr>
          <td>#${d.id}</td>
          <td>${d.diameterMm.toFixed(3)} mm</td>
          <td>${d.areaMm2.toFixed(4)} mm²</td>
          <td>${d.patchCount}</td>
          <td>${(d.maxProb * 100).toFixed(1)}%</td>
        </tr>`
      )
      .join("");
  } else {
    depositsSection.classList.add("hidden");
    depositsBody.innerHTML = "";
  }
}

async function init() {
  try {
    const healthRes = await fetch("/api/health");
    const health = await healthRes.json();
    if (health.ok) {
      modelStatus.textContent = "Model 1: DenseNet-121 ONNX Ready";
    } else {
      modelStatus.textContent = "Model 1: Error";
    }
  } catch {
    modelStatus.textContent = "Model 1: Offline";
  }
}

init();
