const path = require("path");
const sharp = require("sharp");

const EXAMPLES_DIR = path.join(__dirname, "..", "public", "examples");

async function buildComposite(filename, grid) {
  const patchSize = 96;
  const rows = grid.length;
  const cols = grid[0].length;
  const composites = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const name = grid[r][c];
      if (!name) continue;
      composites.push({
        input: path.join(EXAMPLES_DIR, name),
        top: r * patchSize,
        left: c * patchSize,
      });
    }
  }

  await sharp({
    create: {
      width: cols * patchSize,
      height: rows * patchSize,
      channels: 3,
      background: { r: 248, g: 248, b: 250 },
    },
  })
    .composite(composites)
    .png()
    .toFile(path.join(EXAMPLES_DIR, filename));
}

async function main() {
  const N0 = "hospital0_normal.png";
  const N1 = "hospital1_normal.png";
  const N3 = "hospital3_normal.png";
  const T0 = "hospital0_tumor.png";
  const T1 = "hospital1_tumor.png";
  const T2 = "hospital2_tumor.png";

  await buildComposite("composite_normal_slide.png", [
    [null, N0, N1, null],
    [N0, N3, N1, N0],
    [N1, N0, N3, N1],
    [null, N3, N0, null],
  ]);

  await buildComposite("composite_tumor_slide.png", [
    [null, N0, N1, null],
    [N0, T0, T1, N0],
    [N1, T2, T0, N3],
    [null, N3, N1, null],
  ]);

  console.log("Generated composite sample slides.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
