export const SAMPLE_MATTER_TITLE = "Tabletop Lunar Regolith Optical Sorter";
export const SAMPLE_DISCLOSURE_FILENAME = "sample-inventor-disclosure.txt";
export const SAMPLE_DISCLOSURE = [
  `Invention Title: ${SAMPLE_MATTER_TITLE}`,
  "Problem: Existing lunar simulant sorters rely on heavy centrifuges that cannot fit on benchtop test rigs and mix ilmenite grains with silicate fines.",
  "Architecture: A striped inclined vibrating ramp feeds regolith particles onto a matte sorting tray bounded by a resilient felt stop along the lower tray edge.",
  "Sensing & Actuation: A dual-band optical sensor positioned 40 mm above the tray measures reflectance contrast between ilmenite particles above 200 microns and basaltic fines, outputs an observable telemetry trace over a serial bus interface, and triggers a low-pressure pneumatic diverter valve within 12 milliseconds.",
  "Control Loop: A closed-loop microcontroller regulates ramp vibration frequency between 35 Hz and 55 Hz based on hopper flow rate so particles form a monolayer prior to optical inspection.",
  "Alternative Embodiments: An electrostatic deflector plate may substitute for the pneumatic valve in vacuum chambers; the felt stop may be replaced with a silicone bumper for wet mineral slurries.",
].join("\n\n");
