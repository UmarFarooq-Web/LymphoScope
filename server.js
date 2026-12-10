const fs = require("fs");
const path = require("path");
const express = require("express");
const multer = require("multer");
const { analyzeImage, getSession, getSettings } = require("./src/analyzer");

const app = express();
const PORT = process.env.PORT || 3000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", async (_req, res) => {
  try {
    await getSession();
    const settings = getSettings();
    res.json({
      ok: true,
      model: settings.model.description,
      patchSize: settings.input.size,
      temperature: settings.temperature,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/examples", (_req, res) => {
  const examplesDir = path.join(__dirname, "public", "examples");
  if (!fs.existsSync(examplesDir)) {
    return res.json({ examples: [] });
  }
  const files = fs
    .readdirSync(examplesDir)
    .filter((f) => /\.(png|jpe?g|webp|tiff?)$/i.test(f))
    .sort()
    .map((file) => ({
      file,
      url: `/examples/${file}`,
      label: file.replace(/\.[^.]+$/, "").replace(/_/g, " "),
    }));
  res.json({ examples: files });
});

app.post("/api/analyze", upload.single("image"), async (req, res) => {
  try {
    let buffer;
    if (req.file) {
      buffer = req.file.buffer;
    } else if (req.body && req.body.exampleFile) {
      const safeName = path.basename(req.body.exampleFile);
      const examplePath = path.join(__dirname, "public", "examples", safeName);
      if (!fs.existsSync(examplePath)) {
        return res.status(404).json({ error: "Example file not found." });
      }
      buffer = fs.readFileSync(examplePath);
    } else {
      return res.status(400).json({ error: "No image uploaded or selected." });
    }

    const micronsPerPixel = Number(req.body.micronsPerPixel) || 0.243;
    const threshold = Number(req.body.threshold) || 0.5;
    const stride = req.body.stride ? Number(req.body.stride) : undefined;
    const stainNormalize =
      req.body.stainNormalize === undefined
        ? true
        : req.body.stainNormalize === true || req.body.stainNormalize === "true";

    const result = await analyzeImage(buffer, {
      micronsPerPixel,
      threshold,
      stride,
      stainNormalize,
    });
    res.json(result);
  } catch (err) {
    console.error("Analysis error:", err);
    res.status(500).json({ error: err.message || "Failed to analyze image." });
  }
});

async function start() {
  await getSession();
  app.listen(PORT, () => {
    console.log(`LymphoScope running at http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}

module.exports = { app, start };
