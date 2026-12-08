import type { Drawing } from "../src/intake";

export type DrawingEntry = Pick<Drawing, "id" | "label" | "description"> & {
  key: number;
  file: File | null;
  approved: boolean;
};

function encodeFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string" || !reader.result.includes(",")) reject(new Error("drawing_read_failed"));
      else resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new Error("drawing_read_failed"));
    reader.onabort = () => reject(new Error("drawing_read_failed"));
    reader.readAsDataURL(file);
  });
}

export async function drawingPayload(drawings: DrawingEntry[], intake: object) {
  const files = drawings.map(({ key: _key, file, ...fields }) => {
    if (!file) throw new Error("Choose a file for every drawing or remove empty entries.");
    const mime = file.type || (/\.png$/i.test(file.name) ? "image/png" : /\.jpe?g$/i.test(file.name) ? "image/jpeg" : "");
    return { file, fields: { ...fields, mime, data: "" } };
  });
  const envelope = new TextEncoder().encode(JSON.stringify({
    ...intake, drawings: files.map(({ fields }) => fields),
  })).byteLength;
  if (envelope + files.reduce((sum, { file }) => sum + file.size, 0) > 2 * 1024 * 1024) {
    throw new Error("Intake exceeds 2 MiB total. Reduce the text or remove or resize drawings, then try again.");
  }
  try {
    return await Promise.all(files.map(async ({ file, fields }) => ({ ...fields, data: await encodeFile(file) })));
  } catch {
    throw new Error("Could not read a drawing file. Select the file again and retry.");
  }
}

export function DrawingIntake({ drawings, onChange, nextKey }: {
  drawings: DrawingEntry[];
  onChange: (entries: DrawingEntry[]) => void;
  nextKey: () => number;
}) {
  return (
    <section className="pilot-section" aria-labelledby="pilot-drawings-title">
      <h4 id="pilot-drawings-title">Supplied drawings <span className="pilot-hint">(optional)</span></h4>
      <p id="pilot-drawings-help" className="pilot-hint">
        Add static PNG or JPEGs in the order they should appear. Max 24; each up to 4096 pixels per side and 8,388,608 pixels total.
        The drawings and text share the 2 MiB intake limit. Only the captions and descriptions may be used for drafting.
      </p>
      {drawings.map((drawing, index) => {
        const prefix = `drawing-${drawing.key}`;
        const update = (patch: Partial<DrawingEntry>) => onChange(drawings.map((item) =>
          item.key === drawing.key ? { ...item, approved: false, ...patch } : item));
        return (
          <fieldset className="pilot-record" key={drawing.key}>
            <legend>Drawing {index + 1}</legend>
            <div className="pilot-grid">
              <label htmlFor={`${prefix}-id`}>Drawing ID
                <input id={`${prefix}-id`} name={`${prefix}-id`} spellCheck={false} autoCapitalize="none"
                  required maxLength={64} value={drawing.id} onChange={(event) => update({ id: event.target.value })} />
              </label>
              <label htmlFor={`${prefix}-label`}>Figure label
                <input id={`${prefix}-label`} name={`${prefix}-label`} required maxLength={120}
                  value={drawing.label} onChange={(event) => update({ label: event.target.value })} />
              </label>
            </div>
            <label htmlFor={`${prefix}-description`}>Supplied description
              <textarea id={`${prefix}-description`} name={`${prefix}-description`} rows={2} required maxLength={1600}
                value={drawing.description} onChange={(event) => update({ description: event.target.value })} />
            </label>
            <label htmlFor={`${prefix}-file`}>Fictional drawing file
              <input id={`${prefix}-file`} name={`${prefix}-file`} type="file" required
                aria-describedby="pilot-drawings-help" accept="image/png,image/jpeg,.png,.jpg,.jpeg"
                onChange={(event) => update({ file: event.target.files?.[0] ?? null })} />
            </label>
            <label className="pilot-check">
              <input type="checkbox" name={`${prefix}-approved`} required checked={drawing.approved}
                onChange={(event) => update({ approved: event.target.checked })} />
              Approve this fictional drawing and description
            </label>
            <button type="button" aria-label={`Remove drawing ${index + 1}`}
              onClick={() => onChange(drawings.filter(({ key }) => key !== drawing.key))}>Remove drawing</button>
          </fieldset>
        );
      })}
      {drawings.length < 24 && <button type="button" onClick={() => {
        const key = nextKey();
        onChange([...drawings, { key, id: `D${key}`, label: "", description: "", file: null, approved: false }]);
      }}>Add drawing</button>}
    </section>
  );
}
