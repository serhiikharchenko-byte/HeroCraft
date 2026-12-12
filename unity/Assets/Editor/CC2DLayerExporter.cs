// =====================================================================================
//  CC2DLayerExporter  —  Character Creator 2D  ->  layered PNG sprite sheets + manifest.json
//  Menu: Tools/CC2D/Export Layers for PixiJS
//
//  Idea
//  ----
//  A flat export of a whole slot (e.g. "Gloves") breaks Z-sorting in the browser, because in Unity
//  the LEFT limbs sit BEHIND torso/pants while the RIGHT limbs sit IN FRONT of them. Instead of
//  guessing sides from object names, this tool reads the REAL depth (SortingLayer + sortingOrder)
//  of every renderer, every frame, and splits each layer into depth bands:
//
//      cut = sortingOrder of the torso ("Body" anchor taken from SetupData.partLinks[BodySkin]),
//      renderer.depth <  cut  ->  "back"   band  (behind torso / pants)
//      renderer.depth >= cut  ->  "front"  band
//
//  Extra cuts can be added (pelvis, head, manual numbers) -> more bands. Which renderers belong
//  to which slot comes from the official CC2D link tables (SetupData.*Link), never from "left"/"arm"
//  string filters. The resulting depth order of all layers is written to manifest.json ("z").
//
//  Output
//  ------
//  <project>/PixiExport/manifest.json
//  <project>/PixiExport/base/<clip>_<band>.png
//  <project>/PixiExport/items/<slot>/<itemId>/<clip>_<band>.png
//  (empty layers are NOT written; the player simply hides a layer that has no file)
//
//  Put this file in  Assets/Editor/ . It references the CharacterCreator2D namespace
//  (if your CC2D lives in an .asmdef, add that asmdef to an Editor asmdef next to this file).
// =====================================================================================
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using CharacterCreator2D;
using UnityEditor;
using UnityEngine;
using Object = UnityEngine.Object;

namespace CC2DPixiExport
{
    public enum AlphaMode
    {
        /// <summary>Renders every layer twice (on black and on white) and recovers exact straight alpha.
        /// Correct for ANY shader blend mode, no dark/white fringes. Default.</summary>
        Matte,
        /// <summary>Single render on a transparent background (Color(0,0,0,0)), then un-premultiplies.
        /// Faster, correct only if the CC2D shader outputs premultiplied alpha.</summary>
        Direct
    }

#if UNITY_6000_7_OR_NEWER
    [Unity.Scripting.LifecycleManagement.NoAutoStaticsCleanup]      // editor window keeps static tables on purpose; silences UAL0010/UAL0013 of Unity 6.7
#endif
    public class CC2DLayerExporter : EditorWindow
    {
        // ------------------------------------------------------------------ slots
        sealed class SlotDef
        {
            public string id, label;
            public SlotCategory cat;
            public bool appearance;               // face / hair: part of the character creator, not equipment
            public string tab = "";               // creator tab hint for the player: "body" | "face" | "hair" ("" = by default rules)
            public bool required;                 // player must not offer "none" (body skin)
            public int rank = 3;                  // depth rank inside a band: 0 body skin, 1 skin details (tattoos), 2 base, 3 equipment / appearance
            public bool palettable;               // can be exported in the colour palettes below
            public SlotDef(string id, string label, SlotCategory cat, bool appearance = false) { this.id = id; this.label = label; this.cat = cat; this.appearance = appearance; }
        }

        // To export more slots (Hair, Skirt, ...) just add a line here.
        internal const string ExporterBuild = "2026-12-12-r9 (rig probe)";
        static readonly SlotDef[] SlotDefs =
        {
            new SlotDef("helmet",   "Helmet",   SlotCategory.Helmet),
            new SlotDef("armor",    "Armor",    SlotCategory.Armor),
            new SlotDef("pants",    "Pants",    SlotCategory.Pants),
            new SlotDef("boots",    "Boots",    SlotCategory.Boots),
            new SlotDef("gloves",   "Gloves",   SlotCategory.Gloves),
            new SlotDef("mainhand", "MainHand", SlotCategory.MainHand),
            new SlotDef("offhand",  "OffHand",  SlotCategory.OffHand),
            new SlotDef("cape",     "Cape",     SlotCategory.Cape),
            new SlotDef("skirt",    "Skirt",    SlotCategory.Skirt),
            // character-creator slots (face / hair). Colours are exported neutral and tinted in the player.
            new SlotDef("hair",       "Hair",       SlotCategory.Hair,       true),
            new SlotDef("eyes",       "Eyes",       SlotCategory.Eyes,       true),
            new SlotDef("eyebrow",    "Eyebrow",    SlotCategory.Eyebrow,    true),
            new SlotDef("mouth",      "Mouth",      SlotCategory.Mouth,      true),
            new SlotDef("nose",       "Nose",       SlotCategory.Nose,       true),
            new SlotDef("ear",        "Ear",        SlotCategory.Ear,        true),
            new SlotDef("facialhair", "FacialHair", SlotCategory.FacialHair, true),
            // body: skin variants (Base 00, 01, ... / races) and skin details (tattoos, scars, face paint, make-up)
            new SlotDef("bodyskin",    "Body skin",    SlotCategory.BodySkin,    true) { tab = "body", required = true, rank = 0 },
            new SlotDef("skindetails", "Body accessory (tattoo/scar)", SlotCategory.SkinDetails, false),   // tattoos are ITEMS (equipment), not part of the creator
        };

        static CC2DLayerExporter()
        {
            foreach (var d in SlotDefs) d.palettable = !d.appearance || d.cat == SlotCategory.SkinDetails;
        }

        [Serializable]
        public class Palette { public string name = "Palette"; public Color c1 = Color.white, c2 = Color.gray, c3 = Color.black; }

        // ------------------------------------------------------------------ settings (serialized in the window)
        [SerializeField] CharacterViewer characterViewer;
        [SerializeField] List<AnimationClip> clips = new List<AnimationClip>();

        [SerializeField] int frameWidth = 512;
        [SerializeField] int frameHeight = 512;
        [SerializeField] int framesPerClip = 8;

        [SerializeField] bool autoFit = true;
        [SerializeField] bool fitIncludesItems = true;
        [SerializeField] float padding = 0.1f;               // fraction of the fitted size added on every side
        [SerializeField] float manualOrthoSize = 2f;
        [SerializeField] Vector2 manualCenter = new Vector2(0f, 1f);

        // weapon categories to export (Weapon.weaponCategory). Classes of the game: one-handed swords, sword + shield, two-handed sword.
        // Recolourable equipment: the CC2D mask shader paints regions with Color1/2/3. With this ON every colourable item is exported as
        //   <clip>_<band>.png       = the part that is NOT recoloured (metal, leather...)
        //   <clip>_<band>_mask.png  = R/G/B = how strongly region 1/2/3 is lit  -> the player recolours it live (any colour, per item)
        // (needs 4 renders per frame instead of 1; palettes are not used for these slots any more)
        [SerializeField] bool recolorMasks = true;
        [SerializeField] bool wOne = true, wTwo = true, wShield = true;   // bows / guns / rifles are never exported (not used in the game)

        static string CatName(WeaponCategory c) { return c.ToString(); }
        bool WeaponAllowed(WeaponCategory c)
        {
            switch (c)
            {
                case WeaponCategory.OneHanded: return wOne;
                case WeaponCategory.TwoHanded: return wTwo;
                case WeaponCategory.Shield: return wShield;
                case WeaponCategory.Bow:
                case WeaponCategory.Gun:
                case WeaponCategory.Rifle: return false;
                default: return true;
            }
        }

        [SerializeField] List<Palette> palettes = new List<Palette>();   // extra colour variants of every equipment item / tattoo (the CC2D colour-mask shader cannot be tinted in Pixi)

        [SerializeField] bool exportBase = true;
        [SerializeField] bool[] slotOn;
        [SerializeField] bool[] isolateOn;                   // per slot: cut the depth range of its renderers out of everything else
        [SerializeField] int itemLimit = 0;                  // 0 = all
        [SerializeField] string outputFolder = "PixiExport";

        [SerializeField] bool autoSplit = true;
        [SerializeField] long manualThreshold = 0;
        [SerializeField] bool alsoSplitAtPelvis = false;
        [SerializeField] string extraThresholds = "";

        [SerializeField] AlphaMode alphaMode = AlphaMode.Matte;
        [SerializeField] bool tintable = true;
        [SerializeField] bool portraitPass = true;            // extra close-up of the head (1 frame) for the creator's zoom
        [SerializeField] bool bothBodies = true;             // export Male -> <out>/male and Female -> <out>/female in one go               // neutral skin/hair/eye colours as separate tintable layers

        Vector2 scroll;
        const int MaxSheetSize = 4096;

        // ------------------------------------------------------------------ window
        [MenuItem("Tools/CC2D/Export Layers for PixiJS")]
        public static void ShowWindow()
        {
            var w = GetWindow<CC2DLayerExporter>("CC2D → PixiJS");
            w.minSize = new Vector2(430, 680);
        }

        // The game needs at least: Idle (loop), Attack, Hit/Hurt, Death. Picks the best matching clips of the character's Animator
        // (by name); anything missing is simply skipped (the player then falls back to procedural motion). If nothing matches, the first clips are used.
        static readonly string[][] DefaultClipKeys =
        {
            new[] { "idle", "stand", "default" },
            new[] { "attack", "slash", "strike", "swing", "melee" },
            new[] { "hit", "hurt", "damage", "pain" },
            new[] { "death", "die", "dead" },
            new[] { "walk", "run" },
        };
        void AddDefaultClips()
        {
            if (!characterViewer) return;
            var an = characterViewer.GetComponent<Animator>();
            if (!an || !an.runtimeAnimatorController) { Debug.LogWarning("[CC2D->Pixi] The character has no Animator controller: add clips manually."); return; }
            var all = an.runtimeAnimatorController.animationClips.Where(c => c).Distinct().ToList();
            int added = 0;
            foreach (var keys in DefaultClipKeys)
            {
                var c = all.FirstOrDefault(x => keys.Any(k => x.name.ToLowerInvariant().Contains(k)));
                if (c && !clips.Contains(c)) { clips.Add(c); added++; }
            }
            // ALL attack variants: the player picks one by what is equipped (two-handed / one-handed right / left / dual wield / shield)
            foreach (var c in all.Where(x => new[] { "attack", "slash", "strike", "swing", "melee", "bash" }.Any(k => x.name.ToLowerInvariant().Contains(k))).Take(8))
                if (!clips.Contains(c)) { clips.Add(c); added++; }
            if (clips.Count(c => c) == 0) foreach (var c in all.Take(4)) { clips.Add(c); added++; }
            Debug.Log("[CC2D->Pixi] default clips added: " + added + "  (now: " + string.Join(", ", clips.Where(c => c).Select(c => c.name).ToArray()) + ")");
        }

        void OnEnable()
        {
            if (clips == null) clips = new List<AnimationClip>();
            if (slotOn == null || slotOn.Length != SlotDefs.Length)
            {
                slotOn = new bool[SlotDefs.Length];
                for (int i = 0; i < slotOn.Length; i++) slotOn[i] = true;
            }
            if (isolateOn == null || isolateOn.Length != SlotDefs.Length)
            {
                isolateOn = new bool[SlotDefs.Length];
                for (int i = 0; i < isolateOn.Length; i++)
                    isolateOn[i] = SlotDefs[i].id == "mainhand" || SlotDefs[i].id == "offhand" || SlotDefs[i].id == "cape" || (SlotDefs[i].appearance && SlotDefs[i].rank >= 3);
            }
        }

        void OnGUI()
        {
            scroll = EditorGUILayout.BeginScrollView(scroll);

            Header("Character");
            characterViewer = (CharacterViewer)EditorGUILayout.ObjectField("CharacterViewer", characterViewer, typeof(CharacterViewer), true);
            if (!characterViewer && Selection.activeGameObject)
            {
                var sel = Selection.activeGameObject.GetComponentInParent<CharacterViewer>();
                if (sel && GUILayout.Button("Use selected: " + sel.name)) characterViewer = sel;
            }

            if (characterViewer)
                EditorGUILayout.HelpBox("Body type now: " + characterViewer.bodyType + (bothBodies ? ". Both genders will be exported into <output>/male and <output>/female; the current body type is restored afterwards." : ". Only this body type will be exported into <output>."), MessageType.Info);

            bothBodies = EditorGUILayout.ToggleLeft(new GUIContent("Export BOTH genders (male/ + female/)", "Switches the character's body type with CharacterViewer.SetBodyType for each export and puts it back afterwards."), bothBodies);

            Header("Animation clips");
            var so = new SerializedObject(this);
            EditorGUILayout.PropertyField(so.FindProperty("clips"), new GUIContent("Clips (idle, jump, attack, …)"), true);
            so.ApplyModifiedProperties();
            using (new EditorGUI.DisabledScope(!characterViewer))
            {
                if (GUILayout.Button("Add default minimal set (Idle, Attack, Hit, Death, Walk)"))
                    AddDefaultClips();
                if (GUILayout.Button("Add all clips from the character's Animator"))
                {
                    var an = characterViewer.GetComponent<Animator>();
                    if (an && an.runtimeAnimatorController)
                        foreach (var c in an.runtimeAnimatorController.animationClips)
                            if (c && !clips.Contains(c)) clips.Add(c);
                }
            }
            framesPerClip = Mathf.Clamp(EditorGUILayout.IntField("Frames per clip", framesPerClip), 1, 256);

            Header("Frame / camera");
            frameWidth = Mathf.Clamp(EditorGUILayout.IntField("Frame width", frameWidth), 16, MaxSheetSize);
            frameHeight = Mathf.Clamp(EditorGUILayout.IntField("Frame height", frameHeight), 16, MaxSheetSize);
            autoFit = EditorGUILayout.Toggle(new GUIContent("Auto-fit camera", "Fits an orthographic camera to the union of all visible renderers over all clips/frames."), autoFit);
            if (autoFit)
            {
                padding = EditorGUILayout.Slider(new GUIContent("Padding", "Extra margin as a fraction of the fitted size (tall helmets, weapons)."), padding, 0f, 1f);
                fitIncludesItems = EditorGUILayout.Toggle(new GUIContent("Fit includes all items", "Measure every exported item too (slower, but nothing gets cropped)."), fitIncludesItems);
            }
            else
            {
                manualOrthoSize = Mathf.Max(0.01f, EditorGUILayout.FloatField("Ortho size (half height)", manualOrthoSize));
                manualCenter = EditorGUILayout.Vector2Field("Camera center (world XY)", manualCenter);
            }
            tintable = EditorGUILayout.Toggle(new GUIContent("Tintable skin / hair / eyes", "Exports skin and hair/eye/brow/mouth colours NEUTRAL (white) on separate layers; the player tints them (skin colour picker, hair colour…). Equipment colours are exported as they are."), tintable);
            portraitPass = EditorGUILayout.Toggle(new GUIContent("Head close-up (portrait)", "Extra high-detail render of the head (first frame of the first clip) so the character creator can zoom in on the face without blur."), portraitPass);
            alphaMode = (AlphaMode)EditorGUILayout.EnumPopup(new GUIContent("Alpha mode", "Matte = exact alpha for any shader (2 renders/frame). Direct = 1 render on transparent."), alphaMode);

            Header("Slots to export");
            exportBase = EditorGUILayout.ToggleLeft("Base (body skin + every slot NOT ticked below)", exportBase);
            for (int i = 0; i < SlotDefs.Length; i++)
            {
                EditorGUILayout.BeginHorizontal();
                slotOn[i] = EditorGUILayout.ToggleLeft(SlotDefs[i].label, slotOn[i], GUILayout.Width(150));
                isolateOn[i] = EditorGUILayout.ToggleLeft(new GUIContent("isolate depth range",
                    "Cuts the real sortingOrder range of this slot's renderers out of the body and other layers, so the layer lands EXACTLY between the body parts it sits between in Unity (e.g. a bow between the legs). More bands/files."), isolateOn[i]);
                EditorGUILayout.EndHorizontal();
            }
            itemLimit = Mathf.Max(0, EditorGUILayout.IntField(new GUIContent("Items per slot (0 = all)"), itemLimit));

            Header("Weapon types (MainHand / OffHand)");
            EditorGUILayout.BeginHorizontal();
            wOne = EditorGUILayout.ToggleLeft("One-handed", wOne, GUILayout.Width(110));
            wTwo = EditorGUILayout.ToggleLeft("Two-handed", wTwo, GUILayout.Width(110));
            wShield = EditorGUILayout.ToggleLeft("Shield", wShield, GUILayout.Width(80));
            EditorGUILayout.EndHorizontal();
            EditorGUILayout.HelpBox("'Items per slot' for weapons counts PER weapon type (e.g. 3 = 3 one-handed + 3 two-handed + 3 shields). The player's classes use One-handed (two swords / sword+shield) and Two-handed.", MessageType.None);

            recolorMasks = EditorGUILayout.ToggleLeft(new GUIContent("Recolourable equipment (mask export, any colour in game)", "Exports armor/weapons/tattoos as 'rest' + 3-channel colour mask so players can recolour every item. Replaces the fixed palettes below for these slots."), recolorMasks);
            Header("Colour palettes (equipment + tattoos)");
            EditorGUILayout.HelpBox("Armor / weapons / cloth use CC2D's 3-colour mask shader, which Pixi cannot recolour. Every palette below re-renders EVERY item of those slots with Color1/2/3 set (tattoos: ink = Color 1). Items appear in the player as 'Name · Palette'. 0 palettes = original colours only. Files grow (items x palettes).", MessageType.None);
            var so2 = new SerializedObject(this);
            EditorGUILayout.PropertyField(so2.FindProperty("palettes"), new GUIContent("Palettes"), true);
            so2.ApplyModifiedProperties();
            if (GUILayout.Button("Add 4 sample palettes (red / blue / green / dark)"))
            {
                palettes.Add(new Palette { name = "Red",   c1 = new Color(.75f, .1f, .1f), c2 = new Color(.95f, .8f, .3f), c3 = new Color(.25f, .05f, .05f) });
                palettes.Add(new Palette { name = "Blue",  c1 = new Color(.15f, .35f, .85f), c2 = new Color(.85f, .9f, 1f), c3 = new Color(.05f, .1f, .3f) });
                palettes.Add(new Palette { name = "Green", c1 = new Color(.2f, .6f, .2f), c2 = new Color(.8f, .7f, .35f), c3 = new Color(.06f, .2f, .06f) });
                palettes.Add(new Palette { name = "Dark",  c1 = new Color(.15f, .15f, .17f), c2 = new Color(.55f, .55f, .6f), c3 = new Color(.05f, .05f, .06f) });
            }
            outputFolder = EditorGUILayout.TextField(new GUIContent("Output folder", "Relative to the project root (next to Assets/), or an absolute path."), outputFolder);

            Header("Depth split (sorting buckets)");
            autoSplit = EditorGUILayout.Toggle(new GUIContent("Auto threshold from torso", "Cut = sortingOrder of the torso renderer (SetupData.partLinks[BodySkin][\"Body\"])."), autoSplit);
            if (!autoSplit) manualThreshold = EditorGUILayout.LongField("Manual threshold (depth)", manualThreshold);
            alsoSplitAtPelvis = EditorGUILayout.Toggle(new GUIContent("Also cut at pelvis", "Adds a second cut at the Hip renderer's depth (3 bands) if torso and pelvis sit at different depths."), alsoSplitAtPelvis);
            extraThresholds = EditorGUILayout.TextField(new GUIContent("Extra cuts (comma separated)", "Optional additional depth cuts, e.g. to separate Helmet B from Helmet F."), extraThresholds);
            if (GUILayout.Button("Log + COPY sorting orders of the character (to pick thresholds)")) DumpDepths();
            using (new EditorGUI.DisabledScope(!characterViewer))
            {
                if (GUILayout.Button("QUICK PROBE (seconds, no rendering): does every slot / item really draw something?", GUILayout.Height(28))) ProbeAll();
                if (GUILayout.Button("RIG PROBE (skeletal-animation feasibility): what exactly moves / swaps / deforms in the clips?", GUILayout.Height(28))) ProbeRig();
            }

            EditorGUILayout.Space();
            if (Application.isPlaying)
                EditorGUILayout.HelpBox("Edit Mode export is recommended (Play Mode may run Animator/Update on top of sampled poses).", MessageType.Warning);
            using (new EditorGUI.DisabledScope(!characterViewer || clips.Count(c => c) == 0))
            {
                if (GUILayout.Button("Export", GUILayout.Height(34))) StartExport();
            }
            EditorGUILayout.EndScrollView();
        }

        static void Header(string t)
        {
            EditorGUILayout.Space();
            EditorGUILayout.LabelField(t, EditorStyles.boldLabel);
        }

        // ------------------------------------------------------------------ entry points
        string OutputPath()
        {
            string name = string.IsNullOrWhiteSpace(outputFolder) ? "PixiExport" : outputFolder.Trim();
            if (Path.IsPathRooted(name)) return name;
            return Path.GetFullPath(Path.Combine(Directory.GetParent(Application.dataPath).FullName, name));
        }

        void StartExport()
        {
            string err = Validate();
            if (err != null) { EditorUtility.DisplayDialog("CC2D → PixiJS", err, "OK"); return; }

            string rootOut = OutputPath();
            var bodies = bothBodies ? new[] { BodyType.Male, BodyType.Female } : new[] { characterViewer.bodyType };
            Func<BodyType, string> dirOf = bt => bothBodies ? Path.Combine(rootOut, bt.ToString().ToLowerInvariant()) : rootOut;

            var existing = bodies.Select(dirOf).Where(d => Directory.Exists(Path.Combine(d, "base")) || Directory.Exists(Path.Combine(d, "items")) || File.Exists(Path.Combine(d, "manifest.json"))).ToList();
            if (existing.Count > 0 && !EditorUtility.DisplayDialog("CC2D → PixiJS",
                    "Output already contains an export:\n" + string.Join("\n", existing.ToArray()) + "\n\n'base', 'items' and manifest.json will be replaced.", "Replace", "Cancel"))
                return;

            // remember the character as it is, so we can put it back (body type + every equipped part)
            var origBody = characterViewer.bodyType;
            var origParts = new Dictionary<SlotCategory, Part>();
            foreach (SlotCategory c in Enum.GetValues(typeof(SlotCategory))) origParts[c] = characterViewer.slots[c].assignedPart;
            var viewer = characterViewer;

            try
            {
                foreach (var bt in bodies)
                {
                    if (viewer.bodyType != bt) viewer.SetBodyType(bt);      // rebuilds the rig for this gender (same call CC2D's own creator uses)
                    if (!viewer.transform.Find("Root")) throw new Exception("Switching to body type " + bt + " did not build the rig.");
                    Run run = null;
                    try
                    {
                        run = new Run(this, dirOf(bt));
                        run.Execute();
                    }
                    finally
                    {
                        if (run != null) run.Dispose();      // restores equipment / pose / enabled flags, destroys camera + RT
                    }
                }
                EditorUtility.RevealInFinder(Path.Combine(dirOf(bodies[0]), "manifest.json"));
            }
            catch (OperationCanceledException)
            {
                Debug.LogWarning("[CC2D→Pixi] Export cancelled.");
            }
            catch (Exception e)
            {
                Debug.LogException(e);
                EditorUtility.DisplayDialog("CC2D → PixiJS", "Export failed:\n" + e.Message + "\n\nThe scene has been restored. See Console for details.", "OK");
            }
            finally
            {
                EditorUtility.ClearProgressBar();
                try
                {
                    if (viewer && viewer.bodyType != origBody) viewer.SetBodyType(origBody);
                    if (viewer)
                        foreach (var kv in origParts)
                            if (viewer.slots[kv.Key].assignedPart != kv.Value) viewer.EquipPart(kv.Key, kv.Value);
                }
                catch (Exception e) { Debug.LogException(e); }
            }
        }

        string Validate()
        {
            if (!characterViewer) return "Assign a CharacterViewer from the scene.";
            if (EditorUtility.IsPersistent(characterViewer)) return "Assign a CharacterViewer instance from the SCENE (not a prefab asset).";
            if (!characterViewer.gameObject.activeInHierarchy) return "The CharacterViewer GameObject must be active.";
            if (!characterViewer.transform.Find("Root")) return "The character has no 'Root' child (body not built). Select the CharacterViewer and press 'Initialize' / change body type once.";
            if (clips.Count(c => c) == 0) AddDefaultClips();            // nothing chosen: use the default minimal set automatically
            if (clips.Count(c => c) == 0) return "Add at least one AnimationClip (the character has no Animator clips).";
            if (!exportBase && !slotOn.Any(b => b)) return "Nothing to export: tick Base and/or at least one slot.";
            if (!PartList.Static) return "PartList (Resources/CC2D_PartList) not found.";
            return null;
        }

        // ------------------------------------------------------------------ debug helper
        void DumpDepths()
        {
            if (!characterViewer) { Debug.LogWarning("Assign a CharacterViewer first."); return; }
            var root = characterViewer.transform;
            var owner = new Dictionary<Renderer, string>();
            foreach (var d in SlotDefs)
                foreach (var p in Run.LinkPaths(d.cat))
                {
                    var t = root.Find(p);
                    var r = t ? t.GetComponent<Renderer>() : null;
                    if (r) owner[r] = d.label;
                    else if (d.cat == SlotCategory.Cape) { /* reported below */ }
                }
            var rs = root.GetComponentsInChildren<Renderer>(true).Where(r => IsDrawable(r))
                         .OrderBy(Depth).ToList();
            var sb = new StringBuilder("[CC2D->Pixi] sorting depth table (back -> front)  character=" + characterViewer.name + "  body=" + characterViewer.bodyType + "\n");
            foreach (var r in rs)
            {
                var sr = r as SpriteRenderer;
                string own; owner.TryGetValue(r, out own);
                sb.AppendFormat("{0,6} | {1,-9} | {2}{3}\n", Depth(r), own ?? "base/other", PathOf(root, r.transform),
                    HasContent(r) ? "" : "   (no sprite)");
            }
            foreach (var d in SlotDefs)
                if (!Run.LinkPaths(d.cat).Any(p => root.Find(p))) sb.AppendLine("NOTE: no link path matched for slot " + d.label);
            string txt = sb.ToString();
            EditorGUIUtility.systemCopyBuffer = txt;
            Debug.Log(txt + "\n(copied to clipboard - paste it into the chat)");
        }


        // ------------------------------------------------------------------ quick probe (no cameras, no PNGs: a few seconds)
        /// <summary>
        /// Equips every part of every slot (one at a time) and checks what appears: renderers that become visible WITH content,
        /// or - for tattoos - a texture that appears on the skin materials. Reports per slot + per failing item, copies it to the
        /// clipboard and writes probe.txt. Restores the character afterwards.
        /// </summary>
        void ProbeAll()
        {
            if (!characterViewer) return;
            var v = characterViewer; var root = v.transform;
            var sb = new StringBuilder();
            sb.AppendLine("[CC2D->Pixi] QUICK PROBE  exporter=" + ExporterBuild + "  character=" + v.name + "  body=" + v.bodyType);
            var snap0 = Snapshot.Capture(root);
            var orig = new Dictionary<SlotCategory, Part>();
            foreach (SlotCategory c in Enum.GetValues(typeof(SlotCategory))) { try { orig[c] = v.slots[c].assignedPart; } catch { } }
            int totalBad = 0;
            try
            {
                for (int si = 0; si < SlotDefs.Length; si++)
                {
                    var d = SlotDefs[si];
                    EditorUtility.DisplayProgressBar("CC2D quick probe", d.label, si / (float)SlotDefs.Length);
                    var all = PartList.Static.FindParts(d.cat) ?? new List<Part>();
                    var parts = all.Where(p => p && (p.supportedBody == null || !p.supportedBody.Any() || p.supportedBody.Contains(v.bodyType))).ToList();
                    var links = Run.LinkPaths(d.cat).ToList();
                    int linkFound = links.Count(p => root.Find(p));
                    foreach (var dd in SlotDefs) v.EquipPart(dd.cat, (Part)null);
                    snap0.RestoreVisibility();
                    var before = ProbeState(d.cat, v, root);
                    int ok = 0, weaponSkipped = 0; var bad = new List<string>(); var okNames = new List<string>();
                    foreach (var p in parts)
                    {
                        if (p is Weapon && !WeaponAllowed(((Weapon)p).weaponCategory)) { weaponSkipped++; continue; }
                        string why = null; HashSet<string> after = null;
                        try { v.EquipPart(d.cat, p); after = ProbeState(d.cat, v, root); }
                        catch (Exception e) { why = "exception: " + e.GetType().Name + " " + e.Message; }
                        finally { v.EquipPart(d.cat, (Part)null); snap0.RestoreVisibility(); }
                        if (why == null && after != null && after.Except(before).Any()) { ok++; if (okNames.Count < 3) okNames.Add(p.name); }
                        else bad.Add(p.name + (why != null ? " (" + why + ")" : ""));
                    }
                    totalBad += bad.Count + ((parts.Count - weaponSkipped) == 0 && all.Count > 0 ? 1 : 0);
                    string status = parts.Count - weaponSkipped == 0 ? (all.Count == 0 ? "NO PARTS IN CC2D" : "NO PARTS FOR THIS BODY (" + all.Count + " in total)")
                                  : ok == parts.Count - weaponSkipped ? "OK" : ok == 0 ? "NOTHING DRAWS" : "PARTIAL";
                    sb.AppendFormat("{0,-30} parts={1,-3} draw={2,-3} linkPaths={3}/{4}  {5}{6}\n", d.label, parts.Count - weaponSkipped, ok, linkFound, links.Count, status,
                        weaponSkipped > 0 ? "  (skipped bows/guns: " + weaponSkipped + ")" : "");
                    if (bad.Count > 0) sb.AppendLine("     does not draw: " + string.Join(", ", bad.Take(12)) + (bad.Count > 12 ? " ... +" + (bad.Count - 12) : ""));
                    if (ok > 0) sb.AppendLine("     e.g. " + string.Join(", ", okNames));
                    if (linkFound == 0 && d.cat != SlotCategory.SkinDetails) sb.AppendLine("     NOTE: the rig has none of the link paths now (" + string.Join(" | ", links.Take(2)) + ") - may only appear when equipped");
                }
            }
            catch (Exception e) { sb.AppendLine("PROBE FAILED: " + e); Debug.LogException(e); }
            finally
            {
                EditorUtility.ClearProgressBar();
                try
                {
                    foreach (var dd in SlotDefs) v.EquipPart(dd.cat, (Part)null);
                    foreach (var kv in orig) if (kv.Value) v.EquipPart(kv.Key, kv.Value);
                    snap0.RestorePose(); snap0.RestoreVisibility();
                }
                catch (Exception e) { Debug.LogException(e); }
            }
            sb.AppendLine(totalBad == 0 ? "RESULT: every part draws." : "RESULT: " + totalBad + " problem(s) - slots with NOTHING DRAWS will export empty.");
            string txt = sb.ToString();
            try { Directory.CreateDirectory(OutputPath()); File.WriteAllText(Path.Combine(OutputPath(), "probe.txt"), txt); } catch { }
            EditorGUIUtility.systemCopyBuffer = txt;
            Debug.Log(txt + "\n(copied to clipboard, also saved to probe.txt)");
        }


        // ------------------------------------------------------------------ rig probe: can the clips be replayed as per-sprite transform tracks?
        sealed class RStat
        {
            public string path, kind, shader = "?", sprite = "";
            public int samples, shearSamples, negScale, spriteInfoBad;
            public Vector3 minP = new Vector3(1e9f, 1e9f, 1e9f), maxP = new Vector3(-1e9f, -1e9f, -1e9f), minS = new Vector3(1e9f, 1e9f, 1e9f), maxS = new Vector3(-1e9f, -1e9f, -1e9f);
            public float minRot = 1e9f, maxRot = -1e9f;
            public HashSet<int> orders = new HashSet<int>(); public HashSet<string> sprites = new HashSet<string>();
            public bool seenOn, seenOff, colorVaries, flipVaries; public Color firstColor; public bool hasColor; public int bones, verts; public string note = "";
        }

        void ProbeRig()
        {
            if (!characterViewer) return;
            var v = characterViewer; var root = v.transform;
            var cl = clips.Where(c => c).Distinct().ToList();
            var sb = new StringBuilder();
            sb.AppendLine("[CC2D->Pixi] RIG PROBE  exporter=" + ExporterBuild + "  character=" + v.name + "  body=" + v.bodyType + "  clips=" + cl.Count);
            if (cl.Count == 0) { Debug.LogWarning("Add animation clips first."); return; }
            var snap0 = Snapshot.Capture(root);
            var orig = new Dictionary<SlotCategory, Part>();
            foreach (SlotCategory c in Enum.GetValues(typeof(SlotCategory))) { try { orig[c] = v.slots[c].assignedPart; } catch { } }
            var animator = v.GetComponent<Animator>(); bool animWas = animator && animator.enabled; if (animator) animator.enabled = false;
            var stats = new Dictionary<Renderer, RStat>();
            var clipInfo = new StringBuilder(); var bindSummary = new Dictionary<string, int>(); var missing = new HashSet<string>(); var events = new HashSet<string>();
            try
            {
                // ---- 1) what the clips animate (curve bindings)
                foreach (var clip in cl)
                {
                    var cb = AnimationUtility.GetCurveBindings(clip); var ob = AnimationUtility.GetObjectReferenceCurveBindings(clip);
                    int unresolved = 0;
                    foreach (var bd in cb.Concat(ob))
                    {
                        string prop = bd.propertyName; int dot = prop.IndexOf('.'); if (dot > 0) prop = prop.Substring(0, dot);
                        string key = (bd.type != null ? bd.type.Name : "?") + "." + prop;
                        int n; bindSummary.TryGetValue(key, out n); bindSummary[key] = n + 1;
                        if (!string.IsNullOrEmpty(bd.path) && !root.Find(bd.path)) { unresolved++; missing.Add(bd.path); }
                    }
                    foreach (var e in AnimationUtility.GetAnimationEvents(clip)) events.Add(clip.name + ":" + e.functionName);
                    clipInfo.AppendFormat("  clip {0,-26} length={1:0.###}s  fps={2}  loop={3}  curves={4}  spriteCurves={5}  unresolvedPaths={6}\n", clip.name, clip.length, clip.frameRate, clip.isLooping, cb.Length, ob.Length, unresolved);
                }

                // ---- 2) sample every clip with typical loadouts equipped (one-hand+shield, two-hander, dual one-hand) and record every drawable renderer
                var weapons = (PartList.Static.FindParts(SlotCategory.MainHand) ?? new List<Part>()).Where(p => p).OfType<Weapon>().ToList();
                Func<WeaponCategory, Part> firstOf = wc => weapons.FirstOrDefault(w => w.weaponCategory == wc && (w.supportedBody == null || !w.supportedBody.Any() || w.supportedBody.Contains(v.bodyType)));
                var offW = (PartList.Static.FindParts(SlotCategory.OffHand) ?? new List<Part>()).Where(p => p).OfType<Weapon>().ToList();
                Func<WeaponCategory, Part> offOf = wc => offW.FirstOrDefault(w => w.weaponCategory == wc && (w.supportedBody == null || !w.supportedBody.Any() || w.supportedBody.Contains(v.bodyType)));
                var passes = new List<KeyValuePair<string, Part[]>>
                {
                    new KeyValuePair<string, Part[]>("one-hand + shield", new[] { firstOf(WeaponCategory.OneHanded), offOf(WeaponCategory.Shield) }),
                    new KeyValuePair<string, Part[]>("two-hander", new[] { firstOf(WeaponCategory.TwoHanded), null }),
                    new KeyValuePair<string, Part[]>("dual one-hand", new[] { firstOf(WeaponCategory.OneHanded), offOf(WeaponCategory.OneHanded) }),
                };
                int totalSamples = 0, pi = 0;
                foreach (var pass in passes)
                {
                    EditorUtility.DisplayProgressBar("CC2D rig probe", pass.Key, pi++ / (float)passes.Count);
                    foreach (var dd in SlotDefs) v.EquipPart(dd.cat, (Part)null);
                    foreach (var dd in SlotDefs)
                    {
                        if (dd.cat == SlotCategory.MainHand || dd.cat == SlotCategory.OffHand || dd.cat == SlotCategory.BodySkin) continue;
                        var any = (PartList.Static.FindParts(dd.cat) ?? new List<Part>()).FirstOrDefault(p => p && (p.supportedBody == null || !p.supportedBody.Any() || p.supportedBody.Contains(v.bodyType)));
                        if (any) v.EquipPart(dd.cat, any);
                    }
                    Part skin; if (orig.TryGetValue(SlotCategory.BodySkin, out skin) && skin) v.EquipPart(SlotCategory.BodySkin, skin);
                    if (pass.Value[0]) v.EquipPart(SlotCategory.MainHand, pass.Value[0]);
                    if (pass.Value[1]) v.EquipPart(SlotCategory.OffHand, pass.Value[1]);
                    snap0.CaptureVisibility();
                    var all = root.GetComponentsInChildren<Renderer>(true).Where(r => IsDrawable(r)).ToList();
                    foreach (var clip in cl)
                    {
                        int n = Mathf.Max(8, Mathf.CeilToInt(clip.length * 30f));
                        for (int i = 0; i < n; i++)
                        {
                            snap0.RestorePose(); snap0.RestoreVisibility(); root.localRotation = Quaternion.identity;
                            clip.SampleAnimation(root.gameObject, n <= 1 ? 0f : clip.length * i / (float)n);
                            totalSamples++;
                            foreach (var r in all)
                            {
                                RStat st; if (!stats.TryGetValue(r, out st)) { st = new RStat { path = PathOf(root, r.transform), kind = r.GetType().Name }; stats[r] = st; try { st.shader = r.sharedMaterial && r.sharedMaterial.shader ? r.sharedMaterial.shader.name : "none"; } catch { } }
                                bool vis = IsVisible(r);
                                if (vis) st.seenOn = true; else { st.seenOff = true; continue; }
                                st.samples++;
                                var t = r.transform; Vector3 p = root.InverseTransformPoint(t.position);
                                float rot = Mathf.DeltaAngle(0f, (Quaternion.Inverse(root.rotation) * t.rotation).eulerAngles.z);
                                Vector3 sc = t.lossyScale;
                                st.minP = Vector3.Min(st.minP, p); st.maxP = Vector3.Max(st.maxP, p); st.minS = Vector3.Min(st.minS, sc); st.maxS = Vector3.Max(st.maxS, sc);
                                st.minRot = Mathf.Min(st.minRot, rot); st.maxRot = Mathf.Max(st.maxRot, rot);
                                if (sc.x < 0 || sc.y < 0) st.negScale++;
                                var m = t.localToWorldMatrix; Vector3 ax = m.GetColumn(0), ay = m.GetColumn(1);
                                if (ax.magnitude > 1e-5f && ay.magnitude > 1e-5f && Mathf.Abs(Vector3.Dot(ax, ay)) / (ax.magnitude * ay.magnitude) > 0.01f) st.shearSamples++;
                                st.orders.Add(r.sortingOrder + (int)(SortingLayer.GetLayerValueFromID(r.sortingLayerID) * 100000));
                                var sr = r as SpriteRenderer;
                                if (sr)
                                {
                                    st.sprites.Add(sr.sprite ? sr.sprite.name : "null");
                                    if (!st.hasColor) { st.firstColor = sr.color; st.hasColor = true; } else if (sr.color != st.firstColor) st.colorVaries = true;
                                    if (sr.flipX || sr.flipY) st.flipVaries = true;
                                }
                                var smr = r as SkinnedMeshRenderer;
                                if (smr) { st.bones = smr.bones != null ? smr.bones.Length : 0; st.verts = smr.sharedMesh ? smr.sharedMesh.vertexCount : 0; }
                            }
                        }
                    }
                }
            }
            catch (Exception e) { sb.AppendLine("PROBE FAILED: " + e); Debug.LogException(e); }
            finally
            {
                EditorUtility.ClearProgressBar();
                try
                {
                    foreach (var dd in SlotDefs) v.EquipPart(dd.cat, (Part)null);
                    foreach (var kv in orig) if (kv.Value) v.EquipPart(kv.Key, kv.Value);
                    snap0.RestorePose(); snap0.RestoreVisibility();
                    if (animator) animator.enabled = animWas;
                }
                catch (Exception e) { Debug.LogException(e); }
            }

            // ---- report
            var seen = stats.Values.Where(x => x.seenOn).ToList();
            Func<RStat, float> travel = x => (x.maxP - x.minP).magnitude;
            var moving = seen.Where(x => travel(x) > 0.001f || (x.maxRot - x.minRot) > 0.1f || (x.maxS - x.minS).magnitude > 0.001f).ToList();
            var orderVar = seen.Where(x => x.orders.Count > 1).ToList(); var spriteVar = seen.Where(x => x.sprites.Count > 1).ToList();
            var toggled = seen.Where(x => x.seenOff).ToList(); var shear = seen.Where(x => x.shearSamples > 0).ToList(); var neg = seen.Where(x => x.negScale > 0).ToList();
            var skinned = seen.Where(x => x.kind == "SkinnedMeshRenderer").ToList(); var meshes = seen.Where(x => x.kind == "MeshRenderer").ToList();
            sb.AppendLine("CLIPS"); sb.Append(clipInfo.ToString());
            sb.AppendLine("WHAT THE CLIPS ANIMATE (binding type.property = count of curves)");
            foreach (var kv in bindSummary.OrderByDescending(k => k.Value)) sb.AppendFormat("  {0,-46} {1}\n", kv.Key, kv.Value);
            if (missing.Count > 0) sb.AppendLine("  curves whose path does not exist in the rig: " + string.Join(", ", missing.Take(8)));
            sb.AppendLine("  animation events: " + (events.Count == 0 ? "none" : string.Join(", ", events.Take(20))));
            sb.AppendLine("SAMPLED RENDERERS (" + seen.Count + " ever visible)  by kind: " + string.Join(", ", seen.GroupBy(x => x.kind).Select(g => g.Key + "=" + g.Count())));
            sb.AppendLine("  moving/rotating/scaling over the clips : " + moving.Count + "   (static: " + (seen.Count - moving.Count) + ")");
            sb.AppendLine("  SORTING ORDER changes during a clip   : " + orderVar.Count + (orderVar.Count > 0 ? "   -> " + string.Join(", ", orderVar.Take(10).Select(x => x.path + " {" + string.Join("/", x.orders.Take(4).Select(o => o.ToString()).ToArray()) + "}")) : ""));
            sb.AppendLine("  SPRITE SWAPS during a clip            : " + spriteVar.Count + (spriteVar.Count > 0 ? "   -> " + string.Join(", ", spriteVar.Take(10).Select(x => x.path + " (" + x.sprites.Count + " sprites)")) : ""));
            sb.AppendLine("  shown/hidden (enabled/active) toggling : " + toggled.Count + (toggled.Count > 0 ? "   -> " + string.Join(", ", toggled.Take(10).Select(x => x.path)) : ""));
            sb.AppendLine("  SHEARED (non-uniform scale under rotation): " + shear.Count + (shear.Count > 0 ? "   -> " + string.Join(", ", shear.Take(10).Select(x => x.path)) + "   (need a full 2x3 matrix per sprite, not just x/y/rot/scale)" : "   (plain position/rotation/scale is enough)"));
            sb.AppendLine("  negative / flipped scale              : " + neg.Count + (neg.Count > 0 ? "   -> " + string.Join(", ", neg.Take(8).Select(x => x.path)) : ""));
            sb.AppendLine("  colour animated                       : " + seen.Count(x => x.colorVaries) + "   flipX/Y used: " + seen.Count(x => x.flipVaries));
            sb.AppendLine("  SKINNED MESHES (deform with bones)    : " + skinned.Count + (skinned.Count > 0 ? "   -> " + string.Join(", ", skinned.Select(x => x.path + " [bones=" + x.bones + " verts=" + x.verts + "]")) : ""));
            sb.AppendLine("  plain meshes                          : " + meshes.Count + (meshes.Count > 0 ? "   -> " + string.Join(", ", meshes.Take(8).Select(x => x.path)) : ""));
            sb.AppendLine("  shaders: " + string.Join(", ", seen.GroupBy(x => x.shader).Select(g => g.Key + " x" + g.Count())));
            sb.AppendLine("PER-RENDERER MOTION RANGE (units of the rig; only moving ones)");
            foreach (var x in moving.OrderByDescending(travel).Take(40))
                sb.AppendFormat("  {0,-70} {1,-18} move={2:0.###} rot={3:0.#}..{4:0.#} sx={5:0.##}..{6:0.##} sy={7:0.##}..{8:0.##} orders={9}{10}\n", x.path, x.kind.Replace("Renderer", ""), travel(x), x.minRot, x.maxRot, x.minS.x, x.maxS.x, x.minS.y, x.maxS.y, x.orders.Count, x.sprites.Count > 1 ? " sprites=" + x.sprites.Count : "");
            string verdict;
            if (skinned.Count == 0 && shear.Count == 0 && spriteVar.Count == 0) verdict = "VERDICT: the clips are pure rigid transforms - per-sprite tracks (x,y,rot,scale,order) replay them EXACTLY. Skeletal playback is fully feasible.";
            else verdict = "VERDICT: feasible with extras: " + (skinned.Count > 0 ? skinned.Count + " skinned mesh(es) need per-frame vertices or a mesh renderer; " : "") + (shear.Count > 0 ? shear.Count + " sheared sprite(s) need a full matrix; " : "") + (spriteVar.Count > 0 ? spriteVar.Count + " sprite-swap track(s); " : "") + (orderVar.Count > 0 ? orderVar.Count + " draw-order track(s); " : "");
            sb.AppendLine(verdict);
            sb.AppendLine("samples taken: " + stats.Count + " renderers x all clips x 3 loadouts");
            string txt = sb.ToString();
            try { Directory.CreateDirectory(OutputPath()); File.WriteAllText(Path.Combine(OutputPath(), "rigprobe.txt"), txt); } catch { }
            EditorGUIUtility.systemCopyBuffer = txt;
            Debug.Log(txt + "\n(copied to clipboard, also saved to rigprobe.txt)");
        }

        /// <summary>What is visibly drawn right now: visible renderers with content (by path) + textures on the skin materials (tattoos).</summary>
        static HashSet<string> ProbeState(SlotCategory cat, CharacterViewer v, Transform root)
        {
            var set = new HashSet<string>();
            foreach (var r in root.GetComponentsInChildren<Renderer>(true))
                if (IsDrawable(r) && IsVisible(r)) set.Add("R:" + PathOf(root, r.transform));
            if (cat == SlotCategory.SkinDetails)
            {
                var skins = v.skins != null ? v.skins.Where(r => r).ToList() : new List<Renderer>();
                foreach (var r in skins)
                {
                    var m = r.sharedMaterial; if (!m) continue;
                    foreach (var n in m.GetTexturePropertyNames()) { var t = m.GetTexture(n); if (t) set.Add("T:" + r.name + ":" + n + "=" + t.name); }
                }
            }
            return set;
        }

        // ------------------------------------------------------------------ shared static helpers
        static long Depth(Renderer r)
        {
            return (long)SortingLayer.GetLayerValueFromID(r.sortingLayerID) * 1000000L + r.sortingOrder;
        }

        static string PathOf(Transform root, Transform t)
        {
            var parts = new List<string>();
            for (var c = t; c && c != root; c = c.parent) parts.Add(c.name);
            parts.Reverse();
            return string.Join("/", parts);
        }

        /// <summary>Everything that draws the character: sprites, meshes AND skinned meshes (CC2D cape / skirt are deforming meshes).</summary>
        static bool IsDrawable(Renderer r) { return r is SpriteRenderer || r is MeshRenderer || r is SkinnedMeshRenderer; }

        static bool HasContent(Renderer r)
        {
            if (r is SkinnedMeshRenderer smr) return smr.sharedMesh != null;
            if (r is SpriteRenderer sr) return sr.sprite != null;
            if (r is MeshRenderer)
            {
                var mf = r.GetComponent<MeshFilter>();
                return mf && mf.sharedMesh;
            }
            return false;
        }

        static bool IsVisible(Renderer r)
        {
            return r && r.enabled && r.gameObject.activeInHierarchy && HasContent(r);
        }

        static string Sanitize(string s)
        {
            if (string.IsNullOrEmpty(s)) return "unnamed";
            var sb = new StringBuilder();
            foreach (char c in s)
                sb.Append(char.IsLetterOrDigit(c) || c == '-' || c == '_' ? c : '_');
            return sb.ToString();
        }

        static string UniqueName(string wanted, HashSet<string> used)
        {
            string n = wanted; int k = 2;
            while (!used.Add(n.ToLowerInvariant())) n = wanted + "_" + k++;
            return n;
        }

        // ------------------------------------------------------------------ bind-pose snapshot
        /// <summary>
        /// Pose = localPosition/Rotation/Scale of EVERY Transform of the character (incl. root).
        /// Visibility = GameObject.activeSelf + Renderer.enabled (animations may animate both).
        /// </summary>
        sealed class Snapshot
        {
            Transform[] ts; Vector3[] pos; Quaternion[] rot; Vector3[] scl; bool[] active;
            Renderer[] rs; bool[] enabled;

            public Renderer[] Renderers { get { return rs; } }

            public static Snapshot Capture(Transform root)
            {
                var s = new Snapshot();
                s.ts = root.GetComponentsInChildren<Transform>(true);
                s.pos = new Vector3[s.ts.Length]; s.rot = new Quaternion[s.ts.Length]; s.scl = new Vector3[s.ts.Length];
                for (int i = 0; i < s.ts.Length; i++)
                {
                    s.pos[i] = s.ts[i].localPosition; s.rot[i] = s.ts[i].localRotation; s.scl[i] = s.ts[i].localScale;
                }
                s.rs = root.GetComponentsInChildren<Renderer>(true);
                s.CaptureVisibility();
                return s;
            }

            public void CaptureVisibility()
            {
                active = new bool[ts.Length];
                for (int i = 0; i < ts.Length; i++) active[i] = ts[i] && ts[i].gameObject.activeSelf;
                enabled = new bool[rs.Length];
                for (int i = 0; i < rs.Length; i++) enabled[i] = rs[i] && rs[i].enabled;
            }

            public void RestorePose()
            {
                for (int i = 0; i < ts.Length; i++)
                {
                    if (!ts[i]) continue;
                    ts[i].localPosition = pos[i]; ts[i].localRotation = rot[i]; ts[i].localScale = scl[i];
                }
            }

            public void RestoreVisibility()
            {
                for (int i = 0; i < ts.Length; i++)
                    if (ts[i] && ts[i].gameObject.activeSelf != active[i]) ts[i].gameObject.SetActive(active[i]);
                for (int i = 0; i < rs.Length; i++)
                    if (rs[i]) rs[i].enabled = enabled[i];
            }

            public void DisableAllRenderers()
            {
                for (int i = 0; i < rs.Length; i++) if (rs[i]) rs[i].enabled = false;
            }
        }

        // ------------------------------------------------------------------ minimal JSON writer
        sealed class JObj : List<KeyValuePair<string, object>>
        {
            public JObj Add(string k, object v) { base.Add(new KeyValuePair<string, object>(k, v)); return this; }
        }

        static void WriteJson(StringBuilder sb, object v, int ind)
        {
            string pad = new string(' ', ind * 2), pad2 = new string(' ', (ind + 1) * 2);
            if (v == null) sb.Append("null");
            else if (v is string) { sb.Append('"'); Escape(sb, (string)v); sb.Append('"'); }
            else if (v is bool) sb.Append((bool)v ? "true" : "false");
            else if (v is int || v is long) sb.Append(Convert.ToString(v, CultureInfo.InvariantCulture));
            else if (v is float) sb.Append(((float)v).ToString("0.####", CultureInfo.InvariantCulture));
            else if (v is double) sb.Append(((double)v).ToString("0.####", CultureInfo.InvariantCulture));
            else if (v is JObj)
            {
                var o = (JObj)v;
                if (o.Count == 0) { sb.Append("{}"); return; }
                sb.Append("{\n");
                for (int i = 0; i < o.Count; i++)
                {
                    sb.Append(pad2).Append('"'); Escape(sb, o[i].Key); sb.Append("\": ");
                    WriteJson(sb, o[i].Value, ind + 1);
                    sb.Append(i + 1 < o.Count ? ",\n" : "\n");
                }
                sb.Append(pad).Append('}');
            }
            else if (v is System.Collections.IEnumerable)
            {
                var list = ((System.Collections.IEnumerable)v).Cast<object>().ToList();
                if (list.Count == 0) { sb.Append("[]"); return; }
                bool simple = list.All(x => x == null || x is string || x is int || x is long || x is float || x is double || x is bool);
                if (simple)
                {
                    sb.Append('[');
                    for (int i = 0; i < list.Count; i++) { if (i > 0) sb.Append(", "); WriteJson(sb, list[i], ind + 1); }
                    sb.Append(']');
                    return;
                }
                sb.Append("[\n");
                for (int i = 0; i < list.Count; i++)
                {
                    sb.Append(pad2);
                    WriteJson(sb, list[i], ind + 1);
                    sb.Append(i + 1 < list.Count ? ",\n" : "\n");
                }
                sb.Append(pad).Append(']');
            }
            else sb.Append('"').Append(v.ToString()).Append('"');
        }

        static void Escape(StringBuilder sb, string s)
        {
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c); else sb.Append(c);
                        break;
                }
            }
        }

        // ======================================================================================
        //  Export run
        // ======================================================================================
        sealed class Job
        {
            public int slotIndex = -1;                  // -1 = base
            public string slotId, slotLabel;
            public string ownerId;                      // layer id prefix: base, base_skin, hair, hair_tint, ear_skin, ...
            public string tint = "";                    // "" | "skin" (player skin colour) | "slot" (player colour of this slot)
            public string fileTag = "";                 // "" | "skin_" | "tint_"
            public int rank = 3;                        // inside a depth band: 0 body skin, 1 skin details, 2 base, 3 equipment / appearance
            public Palette palette;                     // null = original colours
            public int dbgCand, dbgVisible, dbgAlpha;   // diagnostics: renderers offered / visible while sampling / non-empty captures
            public bool masked; public int nCol;        // recolourable: rest + mask export
            public Dictionary<int, Dictionary<string, string>> maskFiles = new Dictionary<int, Dictionary<string, string>>();
            public Part part;
            public string itemId, itemName, itemPackage;
            public List<Renderer> candidates;
            public string relDir;                       // folder relative to the export root
            public Dictionary<int, Dictionary<string, string>> files = new Dictionary<int, Dictionary<string, string>>(); // band -> clip -> path
        }

        sealed class ItemRec
        {
            public int slotIndex; public string id, name, package; public Part part;
            public List<Job> jobs = new List<Job>();
        }

        sealed class LayerStat
        {
            public string id, slotId, tint; public int band; public int rank; public int slotOrder;
            public long min = long.MaxValue, max = long.MinValue;
            public Dictionary<Renderer, long> depths = new Dictionary<Renderer, long>();
            public int z;
            public long Median()
            {
                var v = depths.Values.OrderBy(x => x).ToList();
                return v.Count == 0 ? 0 : v[v.Count / 2];
            }
        }

        sealed class Run : IDisposable
        {
            readonly CC2DLayerExporter s;
            readonly string outDir;
            readonly CharacterViewer viewer;
            readonly Transform root;

            // restore data
            readonly Snapshot snapOrig, snap;
            readonly Dictionary<SlotCategory, Part> origParts = new Dictionary<SlotCategory, Part>();
            readonly bool origAnimatorEnabled; readonly Animator animator;
            readonly float origEmoteIndex;

            // temp objects
            GameObject camGO; Camera cam; RenderTexture rt; Texture2D readTex;

            // scene info
            readonly List<SlotDef> selSlots = new List<SlotDef>();
            readonly List<int> selDefIndex = new List<int>();     // index of selSlots[i] in SlotDefs
            readonly List<Renderer> allRenderers;
            readonly Dictionary<int, List<Renderer>> slotRenderers = new Dictionary<int, List<Renderer>>();
            readonly List<Renderer> baseRenderers = new List<Renderer>();
            Renderer anchorBody, anchorHip;
            readonly List<long> extraCuts = new List<long>();
            readonly HashSet<Renderer> skinSet = new HashSet<Renderer>();
            readonly Dictionary<int, HashSet<Renderer>> slotTint = new Dictionary<int, HashSet<Renderer>>();
            bool tintOn;
            Color origSkin;
            readonly Dictionary<SlotCategory, Color[]> origColors = new Dictionary<SlotCategory, Color[]>();
            readonly Dictionary<SlotCategory, Color[]> origAllColors = new Dictionary<SlotCategory, Color[]>();   // colours of every ticked slot before the export
            bool inPortrait;
            float[] focus;                                        // head crop in main-frame pixels: x, y, w, h
            readonly List<long> isolateCuts = new List<long>();   // computed once from the rig's real depths
            int cuts0Count;                                       // number of cuts (constant)
            List<long> firstFrameCuts;
            string[] bandNames;

            // results
            readonly Dictionary<string, LayerStat> stats = new Dictionary<string, LayerStat>();
            readonly Dictionary<Renderer, KeyValuePair<string, long>> rinfo = new Dictionary<Renderer, KeyValuePair<string, long>>(); // renderer -> (layerId, depth)
            readonly List<string> warnings = new List<string>();

            // layout
            int W, H, N, columns, rows;
            List<AnimationClip> clipList;
            List<string> clipNames = new List<string>();

            bool disposed;

            public Run(CC2DLayerExporter settings, string outDir)
            {
                s = settings; this.outDir = outDir;
                viewer = s.characterViewer; root = viewer.transform;
                W = s.frameWidth; H = s.frameHeight; N = s.framesPerClip;
                columns = Mathf.Max(1, Mathf.Min(N, MaxSheetSize / W));
                rows = (N + columns - 1) / columns;
                if (W * columns > 16384 || H * rows > 16384) throw new Exception("Sprite sheet would exceed 16384 px. Lower frame size or frames per clip.");

                // ---- remember EVERYTHING we will touch (restored in Dispose)
                snapOrig = Snapshot.Capture(root);
                snap = Snapshot.Capture(root);
                animator = viewer.GetComponent<Animator>();
                origAnimatorEnabled = animator && animator.enabled;
                origEmoteIndex = viewer.emoteAnimIndex;
                foreach (SlotCategory c in Enum.GetValues(typeof(SlotCategory)))
                    origParts[c] = viewer.slots[c].assignedPart;
                if (animator) animator.enabled = false;           // we sample clips manually

                for (int i = 0; i < SlotDefs.Length; i++) if (s.slotOn[i]) { selSlots.Add(SlotDefs[i]); selDefIndex.Add(i); }
                foreach (var d in selSlots) { var sl = viewer.slots[d.cat]; origAllColors[d.cat] = new[] { sl.color1, sl.color2, sl.color3 }; }
                allRenderers = root.GetComponentsInChildren<Renderer>(true).Where(r => IsDrawable(r)).ToList();
                BuildOwnership();
                ResolveSkin();
                ParseCuts();
            }

            // ------------------------------------------------------------ ownership (official CC2D link tables, no name filters)
            internal static IEnumerable<string> LinkPaths(SlotCategory c)
            {
                switch (c)
                {
                    case SlotCategory.MainHand: return SetupData.rWeaponLink.Values;
                    case SlotCategory.OffHand: return SetupData.lWeaponLink.Values.Concat(SetupData.bowLink.Values).Concat(SetupData.shieldLink.Values);
                    case SlotCategory.Cape: return new[] { SetupData.capeLink };
                    case SlotCategory.Skirt: return new[] { SetupData.skirtLink };
                    default:
                        Dictionary<string, string> d;
                        return SetupData.partLinks.TryGetValue(c, out d) ? (IEnumerable<string>)d.Values : new string[0];
                }
            }

            Renderer RendererAt(string path)
            {
                var t = root.Find(path);
                return t ? t.GetComponent<Renderer>() : null;
            }

            void BuildOwnership()
            {
                // FX (slash, muzzle, arrow) are not part of any layer
                var fx = new List<Transform>();
                foreach (var p in SetupData.weaponFXLinks.Values.Concat(SetupData.muzzleFXLinks.Values).Concat(new[] { SetupData.arrowLink, "Root/FX" }))
                {
                    var t = root.Find(p);
                    if (t) fx.Add(t);
                }

                var owned = new HashSet<Renderer>();
                for (int i = 0; i < selSlots.Count; i++)
                {
                    var list = new List<Renderer>();
                    if (selSlots[i].cat == SlotCategory.SkinDetails)
                    {
                        // tattoos / scars are a texture of the skin material, not own sprites: they are drawn ON the skin renderers.
                        // (These renderers stay owned by Base / Body skin as well.)
                        var src = viewer.skins != null && viewer.skins.Count > 0 ? viewer.skins.Where(r => r).ToList()
                                : SetupData.partLinks.ContainsKey(SlotCategory.BodySkin) ? SetupData.partLinks[SlotCategory.BodySkin].Values.Select(RendererAt).Where(r => r).ToList() : new List<Renderer>();
                        foreach (var r in src) if (IsDrawable(r)) list.Add(r);
                    }
                    else
                    foreach (var p in LinkPaths(selSlots[i].cat))
                    {
                        var r = RendererAt(p);
                        if (r && (IsDrawable(r)) && owned.Add(r)) list.Add(r);
                    }
                    if (list.Count == 0 && (selSlots[i].cat == SlotCategory.Cape || selSlots[i].cat == SlotCategory.Skirt))
                    {
                        // cape / skirt objects may only exist while a part is equipped: equip one briefly, look again, unequip
                        var any = (PartList.Static.FindParts(selSlots[i].cat) ?? new List<Part>()).FirstOrDefault(p => p);
                        if (any)
                        {
                            try
                            {
                                viewer.EquipPart(selSlots[i].cat, any);
                                foreach (var p in LinkPaths(selSlots[i].cat)) { var r = RendererAt(p); if (r && (IsDrawable(r)) && owned.Add(r)) list.Add(r); }
                            }
                            finally { viewer.EquipPart(selSlots[i].cat, (Part)null); }
                            Debug.Log("[CC2D->Pixi] slot " + selSlots[i].label + ": renderers found only after equipping a part: " + list.Count);
                        }
                    }
                    slotRenderers[i] = list;
                    var tset = new HashSet<Renderer>();
                    List<string> tpaths;
                    if (SetupData.colorableSpriteLinks.TryGetValue(selSlots[i].cat, out tpaths))
                        foreach (var tp in tpaths) { var tr = RendererAt(tp); if (tr) tset.Add(tr); }
                    slotTint[i] = tset;
                    if (list.Count == 0) Debug.LogWarning("[CC2D→Pixi] No renderers found for slot " + selSlots[i].label + " (SetupData link paths do not match this rig).");
                }
                foreach (var r in allRenderers)
                    if (!owned.Contains(r) && !fx.Any(f => r.transform.IsChildOf(f)))
                        baseRenderers.Add(r);

                Dictionary<string, string> body;
                if (SetupData.partLinks.TryGetValue(SlotCategory.BodySkin, out body))
                {
                    string pb, ph;
                    if (body.TryGetValue("Body", out pb)) anchorBody = RendererAt(pb);
                    if (body.TryGetValue("Hip", out ph)) anchorHip = RendererAt(ph);
                }
            }

            void ResolveSkin()
            {
                tintOn = s.tintable;
                if (!tintOn) return;
                if (viewer.skins != null) foreach (var r in viewer.skins) if (r) skinSet.Add(r);
                if (skinSet.Count == 0 && viewer.setupData != null && viewer.setupData.skin != null)
                {
                    var all = root.GetComponentsInChildren<Renderer>(true);
                    foreach (var n in viewer.setupData.skin) { var r = all.FirstOrDefault(x => x.name == n); if (r) skinSet.Add(r); }
                }
                if (skinSet.Count == 0)
                    Debug.LogWarning("[CC2D→Pixi] Could not find the skin renderers (CharacterViewer.skins / SetupData.skin). Skin will be exported with its current colour and will not be tintable.");
                else
                    Debug.Log("[CC2D→Pixi] Tintable skin renderers: " + skinSet.Count);
            }

            /// <summary>Everything tintable is exported WHITE; the player multiplies it by the chosen colour (same as SpriteRenderer.color in CC2D).</summary>
            void NeutralizeColors()
            {
                if (!tintOn) return;
                origSkin = viewer.SkinColor;
                if (skinSet.Count > 0) viewer.SkinColor = Color.white;
                foreach (var d in selSlots)
                {
                    if (!SetupData.colorableSpriteLinks.ContainsKey(d.cat)) continue;
                    var slot = viewer.slots[d.cat];
                    origColors[d.cat] = new[] { slot.color1, slot.color2, slot.color3 };
                    viewer.SetPartColor(d.cat, ColorCode.Color1, Color.white);
                }
            }

            void RestoreColors()
            {
                if (!tintOn) return;
                viewer.SkinColor = origSkin;
                foreach (var kv in origColors) viewer.SetPartColor(kv.Key, ColorCode.Color1, kv.Value[0]);
            }

            /// <summary>Split a slot's renderers by how the player must colour them.</summary>
            List<KeyValuePair<string, List<Renderer>>> Groups(int i)
            {
                var res = new List<KeyValuePair<string, List<Renderer>>>();
                var all = slotRenderers[i];
                if (!tintOn) { res.Add(new KeyValuePair<string, List<Renderer>>("", all)); return res; }
                var skin = all.Where(r => skinSet.Contains(r)).ToList();
                var tinted = all.Where(r => !skinSet.Contains(r) && slotTint[i].Contains(r)).ToList();
                var plain = all.Where(r => !skinSet.Contains(r) && !slotTint[i].Contains(r)).ToList();
                if (plain.Count > 0) res.Add(new KeyValuePair<string, List<Renderer>>("", plain));
                if (tinted.Count > 0) res.Add(new KeyValuePair<string, List<Renderer>>("slot", tinted));
                if (skin.Count > 0) res.Add(new KeyValuePair<string, List<Renderer>>("skin", skin));
                return res;
            }

            static string OwnerId(string slotId, string tint) { return tint == "skin" ? slotId + "_skin" : tint == "slot" ? slotId + "_tint" : slotId; }
            static string FileTag(string tint) { return tint == "skin" ? "skin_" : tint == "slot" ? "tint_" : ""; }

            void ParseCuts()
            {
                foreach (var tok in (s.extraThresholds ?? "").Split(new[] { ',', ';', ' ' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    long v;
                    if (long.TryParse(tok, NumberStyles.Integer, CultureInfo.InvariantCulture, out v)) extraCuts.Add(v);
                    else Debug.LogWarning("[CC2D→Pixi] Ignoring bad extra cut: " + tok);
                }
                BuildIsolateCuts();
                var c = ComputeCuts();
                cuts0Count = c.Count;
                firstFrameCuts = c;
                bandNames = BandNames(cuts0Count + 1);
            }

            /// <summary>
            /// For every "isolate" slot: group its renderers into clusters of consecutive depths that have NO foreign renderer
            /// (body, other slots) between them, and cut right around every cluster. Result: the slot's pieces land exactly between the
            /// neighbours they sit between in Unity (e.g. Bow B/T behind the left leg and hip but in front of the left arm).
            /// </summary>
            void BuildIsolateCuts()
            {
                var everything = new List<Renderer>(baseRenderers);
                foreach (var kv in slotRenderers) everything.AddRange(kv.Value);
                for (int i = 0; i < selSlots.Count; i++)
                {
                    if (!s.isolateOn[selDefIndex[i]] || slotRenderers[i].Count == 0) continue;
                    var own = new HashSet<Renderer>(slotRenderers[i]);
                    var ownD = slotRenderers[i].Select(Depth).OrderBy(x => x).ToList();
                    var foreign = everything.Where(r => !own.Contains(r)).Select(Depth).ToList();
                    long start = ownD[0], prev = ownD[0];
                    for (int k = 1; k <= ownD.Count; k++)
                    {
                        bool close = k == ownD.Count;
                        if (!close)
                        {
                            long d = ownD[k];
                            close = foreign.Any(f => f > prev && f < d);
                            if (!close) { prev = d; continue; }
                        }
                        isolateCuts.Add(start); isolateCuts.Add(prev + 1);
                        if (k < ownD.Count) { start = ownD[k]; prev = ownD[k]; }
                    }
                }
                isolateCuts.Sort();
            }

            static string[] BandNames(int n)
            {
                if (n == 1) return new[] { "all" };
                if (n == 2) return new[] { "back", "front" };
                if (n == 3) return new[] { "back", "mid", "front" };
                return Enumerable.Range(0, n).Select(i => "d" + i).ToArray();
            }

            /// <summary>Cuts are re-evaluated for every frame from the CURRENT sorting orders (animations may change them).</summary>
            List<long> ComputeCuts()
            {
                var cuts = new List<long>();
                if (s.autoSplit)
                {
                    if (anchorBody) cuts.Add(Depth(anchorBody));
                    else if (anchorHip) cuts.Add(Depth(anchorHip));
                    else
                    {
                        var d = allRenderers.Select(Depth).OrderBy(x => x).ToList();
                        cuts.Add(d.Count > 0 ? d[d.Count / 2] : 0);
                        if (firstFrameCuts == null) Debug.LogWarning("[CC2D→Pixi] Torso anchor ('Body') not found - using median depth as the cut. Use 'manual threshold' for precise results.");
                    }
                    if (s.alsoSplitAtPelvis && anchorHip) cuts.Add(Depth(anchorHip));
                }
                else cuts.Add(s.manualThreshold);
                cuts.AddRange(isolateCuts);
                cuts.AddRange(extraCuts);
                cuts.Sort();
                return cuts;
            }

            static int BandOf(List<long> cuts, long depth)
            {
                int b = 0;
                for (int i = 0; i < cuts.Count; i++) if (depth >= cuts[i]) b++;
                return b;
            }

            // ------------------------------------------------------------ main
            public void Execute()
            {
                NeutralizeColors();
                clipList = s.clips.Where(c => c).Distinct().ToList();
                var used = new HashSet<string>();
                foreach (var c in clipList) clipNames.Add(UniqueName(Sanitize(c.name), used));

                // ---- build the job list
                var jobs = new List<Job>();
                var items = new List<ItemRec>();
                if (s.exportBase)
                {
                    var skinB = tintOn ? baseRenderers.Where(r => skinSet.Contains(r)).ToList() : new List<Renderer>();
                    var restB = baseRenderers.Where(r => !(tintOn && skinSet.Contains(r))).ToList();
                    if (skinB.Count > 0)
                        jobs.Add(new Job { slotIndex = -1, slotId = "base", slotLabel = "Base skin", ownerId = "base_skin", tint = "skin", fileTag = "skin_", rank = 0, candidates = skinB, relDir = "base" });
                    jobs.Add(new Job { slotIndex = -1, slotId = "base", slotLabel = "Base", ownerId = "base", rank = 2, candidates = restB, relDir = "base" });
                }

                for (int i = 0; i < selSlots.Count; i++)
                {
                    var parts = PartList.Static.FindParts(selSlots[i].cat) ?? new List<Part>();
                    int rawCount = parts.Count;
                    // parts with an EMPTY / missing supportedBody list (capes, some accessories) fit every body: do not drop them
                    parts = parts.Where(p => p && (p.supportedBody == null || !p.supportedBody.Any() || p.supportedBody.Contains(viewer.bodyType))).ToList();
                    Debug.Log("[CC2D->Pixi] slot " + selSlots[i].label + ": " + rawCount + " parts in CC2D, " + parts.Count + " for body " + viewer.bodyType);
                    if (selSlots[i].cat == SlotCategory.MainHand || selSlots[i].cat == SlotCategory.OffHand)
                    {
                        // weapons: keep the enabled types, and apply the item limit per type
                        parts = parts.Where(p => !(p is Weapon) || s.WeaponAllowed(((Weapon)p).weaponCategory)).ToList();
                        if (s.itemLimit > 0) parts = parts.GroupBy(p => p is Weapon ? ((Weapon)p).weaponCategory : WeaponCategory.OneHanded).SelectMany(g => g.Take(s.itemLimit)).ToList();
                    }
                    else if (s.itemLimit > 0) parts = parts.Take(s.itemLimit).ToList();
                    var ids = new HashSet<string>();
                    var groups = Groups(i);
                    foreach (var p in parts)
                    {
                        var rec = new ItemRec { slotIndex = i, id = UniqueName(Sanitize(p.name), ids), name = p.name, package = p.packageName, part = p };
                        var variants = new List<Palette> { null };
                        if (selSlots[i].palettable && !s.recolorMasks) variants.AddRange(s.palettes);
                        foreach (var pal in variants)
                        {
                            var rec2 = pal == null ? rec : new ItemRec { slotIndex = i, id = UniqueName(rec.id + "__" + Sanitize(pal.name), ids), name = p.name + " · " + pal.name, package = p.packageName, part = p };
                            foreach (var g in groups)
                            {
                                var job = new Job
                                {
                                    slotIndex = i, slotId = selSlots[i].id, slotLabel = selSlots[i].label, part = p, palette = pal,
                                    itemId = rec2.id, itemName = rec2.name, itemPackage = p.packageName,
                                    ownerId = OwnerId(selSlots[i].id, g.Key), tint = g.Key, fileTag = FileTag(g.Key), rank = selSlots[i].rank,
                                    candidates = g.Value, relDir = "items/" + selSlots[i].id + "/" + rec2.id
                                };
                                if (s.recolorMasks && selSlots[i].palettable && pal == null && (g.Key == "" || (selSlots[i].cat == SlotCategory.SkinDetails && g.Key == "skin"))) { job.masked = true; job.nCol = selSlots[i].cat == SlotCategory.SkinDetails ? 1 : 3; }
                                rec2.jobs.Add(job); jobs.Add(job);
                            }
                            if (rec2.jobs.Count > 0) items.Add(rec2);
                        }
                    }
                }
                for (int i = 0; i < selSlots.Count; i++)
                {
                    int nParts = (PartList.Static.FindParts(selSlots[i].cat) ?? new List<Part>()).Count;
                    int nJobs = jobs.Count(j => j.slotIndex == i), nRend = slotRenderers[i] != null ? slotRenderers[i].Count : 0;
                    if (nJobs == 0)
                        warnings.Add("Slot '" + selSlots[i].id + "' exported NOTHING: " + nParts + " part(s) in CC2D, " + nRend + " renderer(s) found by the link tables for this rig"
                                     + (nParts == 0 ? " (CC2D has no parts of this category for this body)" : nRend == 0 ? " (the rig has no renderer at the link path - e.g. the cape/skirt object only exists while equipped)" : " (parts exist but none is supported for body " + viewer.bodyType + ")"));
                }
                Debug.Log("[CC2D->Pixi] exporter build 2026-12-11-r6, slots ticked: " + string.Join(", ", selSlots.Select(d => d.id).ToArray()) + ", item limit " + s.itemLimit + ", recolour masks " + s.recolorMasks);
                if (jobs.Count == 0) throw new Exception("No jobs: no parts found for the ticked slots.");

                CreateCamera();

                // ---- camera
                Bounds? fit = null;
                if (s.autoFit)
                {
                    fit = ComputeFitBounds(jobs);
                    if (!fit.HasValue) throw new Exception("Nothing visible while sampling the clips - nothing to export. Check the clips and the character.");
                    var b = fit.Value;
                    float aspect = (float)W / H;
                    float half = Mathf.Max(b.extents.y, b.extents.x / aspect) * (1f + s.padding);
                    cam.orthographicSize = Mathf.Max(0.01f, half);
                    cam.transform.position = new Vector3(b.center.x, b.center.y, root.position.z - 50f);
                }
                else
                {
                    cam.orthographicSize = s.manualOrthoSize;
                    cam.transform.position = new Vector3(s.manualCenter.x, s.manualCenter.y, root.position.z - 50f);
                }
                cam.transform.rotation = Quaternion.identity;
                cam.aspect = (float)W / H;

                // ---- clean output
                Directory.CreateDirectory(outDir);
                string dBase = Path.Combine(outDir, "base"), dItems = Path.Combine(outDir, "items"), mf = Path.Combine(outDir, "manifest.json");
                if (Directory.Exists(dBase)) Directory.Delete(dBase, true);
                if (Directory.Exists(dItems)) Directory.Delete(dItems, true);
                if (File.Exists(mf)) File.Delete(mf);

                // ---- render
                int totalSteps = jobs.Count * clipList.Count, step = 0;
                foreach (var job in jobs)
                {
                    PrepareJob(job);
                    for (int ci = 0; ci < clipList.Count; ci++)
                    {
                        string label = job.slotLabel + (job.itemId != null ? "/" + job.itemId : "") + "  ·  " + clipNames[ci];
                        if (EditorUtility.DisplayCancelableProgressBar("CC2D → PixiJS", label, (float)step++ / totalSteps))
                            throw new OperationCanceledException();
                        RenderClip(job, clipList[ci], clipNames[ci]);
                    }
                }

                foreach (var j in jobs.Where(j => j.files.Count == 0 && j.slotIndex >= 0 && !jobs.Any(o => o != j && o.slotId == j.slotId && o.itemId == j.itemId && o.files.Count > 0)))
                    warnings.Add("Item '" + j.slotId + "/" + j.itemId + "' rendered NOTHING: candidates seen " + j.dbgCand + ", visible " + j.dbgVisible + ", non-empty captures " + j.dbgAlpha
                                 + (j.dbgVisible == 0 ? " (the renderers are hidden / have no sprite while this part is equipped)" : j.dbgAlpha == 0 ? " (renderers visible but the capture is empty)" : ""));
                foreach (var d in selSlots.Where(d => d.cat == SlotCategory.Cape || d.cat == SlotCategory.Skirt))
                {
                    var hits = root.GetComponentsInChildren<Transform>(true).Where(t => t.name.ToLowerInvariant().Contains(d.cat == SlotCategory.Cape ? "cape" : "skirt")).Select(t => PathOf(root, t)).Take(6).ToArray();
                    warnings.Add("Slot '" + d.id + "' link path: '" + (d.cat == SlotCategory.Cape ? SetupData.capeLink : SetupData.skirtLink) + "'; objects with that name in the rig: " + (hits.Length == 0 ? "none" : string.Join(" | ", hits)));
                }
                if (s.portraitPass) RenderPortraits(jobs);

                // ---- depth order of layers + manifest
                ComputeZ();
                Diagnose();
                WriteManifest(jobs, items, fit);

                int files = jobs.Sum(j => j.files.Values.Sum(d => d.Count));
                Debug.Log("[CC2D→Pixi] Done: " + jobs.Count + " layer owners, " + files + " PNG sheets, " + stats.Count + " depth layers → " + outDir
                          + (warnings.Count > 0 ? "\n" + warnings.Count + " warning(s) written to manifest.json (see 'warnings')." : ""));
                foreach (var w in warnings.Take(15)) Debug.LogWarning("[CC2D→Pixi] " + w);
            }

            // ------------------------------------------------------------ head close-up for the creator
            void RenderPortraits(List<Job> jobs)
            {
                Dictionary<string, string> body; string hp;
                Renderer headR = null;
                if (SetupData.partLinks.TryGetValue(SlotCategory.BodySkin, out body) && body.TryGetValue("Head", out hp)) headR = RendererAt(hp);
                if (!headR) { warnings.Add("Portrait pass skipped: head renderer not found."); return; }
                var headBone = headR.transform.parent ? headR.transform.parent : headR.transform;
                var clip0 = clipList[0];

                Bounds? hb = null;
                var headJobs = new HashSet<Job>();       // only jobs that draw something on the head need a close-up
                foreach (var job in jobs)
                {
                    PrepareJob(job);
                    PoseFrame(clip0, 0f);
                    foreach (var r in job.candidates)
                    {
                        if (!IsVisible(r) || !r.transform.IsChildOf(headBone)) continue;
                        var b = r.bounds;
                        if (b.size == Vector3.zero) continue;
                        headJobs.Add(job);
                        if (hb.HasValue) { var t = hb.Value; t.Encapsulate(b); hb = t; } else hb = b;
                    }
                }
                if (!hb.HasValue) { warnings.Add("Portrait pass skipped: nothing visible on the head."); return; }

                // main camera -> remember (the manifest and the focus rect refer to it)
                float mainOrtho = cam.orthographicSize; Vector3 mainPos = cam.transform.position;
                float mainPpu = H / (2f * mainOrtho);
                float aspect = (float)W / H;
                var h = hb.Value;
                float half = Mathf.Max(h.extents.y, h.extents.x / aspect) * 1.12f;
                float cx = W * 0.5f + (h.center.x - mainPos.x) * mainPpu, cy = H * 0.5f - (h.center.y - mainPos.y) * mainPpu;
                float fw = 2f * half * aspect * mainPpu, fh = 2f * half * mainPpu;
                focus = new[] { cx - fw * 0.5f, cy - fh * 0.5f, fw, fh };

                int sN = N, sCols = columns, sRows = rows;
                N = 1; columns = 1; rows = 1; inPortrait = true;
                cam.orthographicSize = half;
                cam.transform.position = new Vector3(h.center.x, h.center.y, mainPos.z);
                try
                {
                    int k = 0;
                    foreach (var job in jobs.Where(j => headJobs.Contains(j)))
                    {
                        if (EditorUtility.DisplayCancelableProgressBar("CC2D → PixiJS", "Head close-up: " + job.ownerId + (job.itemId != null ? "/" + job.itemId : ""), (float)k++ / Mathf.Max(1, headJobs.Count)))
                            throw new OperationCanceledException();
                        PrepareJob(job);
                        RenderClip(job, clip0, "portrait");
                    }
                }
                finally
                {
                    N = sN; columns = sCols; rows = sRows; inPortrait = false;
                    cam.orthographicSize = mainOrtho; cam.transform.position = mainPos;
                }
            }

            // ------------------------------------------------------------ job preparation / posing
            void PrepareJob(Job job)
            {
                snapOrig.RestorePose();
                snapOrig.RestoreVisibility();
                // base state: every ticked slot empty
                foreach (var d in selSlots) viewer.EquipPart(d.cat, (Part)null);
                if (job.part) viewer.EquipPart(selSlots[job.slotIndex].cat, job.part);
                // tattoos / scars are painted ON the skin: the skin must be there, otherwise nothing is visible to capture
                if (job.slotIndex >= 0 && selSlots[job.slotIndex].cat == SlotCategory.SkinDetails)
                {
                    Part skinPart;
                    if (origParts.TryGetValue(SlotCategory.BodySkin, out skinPart) && skinPart) viewer.EquipPart(SlotCategory.BodySkin, skinPart);
                    else { var anySkin = (PartList.Static.FindParts(SlotCategory.BodySkin) ?? new List<Part>()).FirstOrDefault(p => p && (p.supportedBody == null || !p.supportedBody.Any() || p.supportedBody.Contains(viewer.bodyType))); if (anySkin) viewer.EquipPart(SlotCategory.BodySkin, anySkin); }
                }
                if (job.masked) SetCols(selSlots[job.slotIndex].cat, job.nCol, -1);       // neutral (white) colours: the mask passes start from here
                else if (job.slotIndex >= 0 && selSlots[job.slotIndex].palettable && s.palettes.Count > 0)
                {
                    var cat = selSlots[job.slotIndex].cat;
                    Color[] c = job.palette != null ? new[] { job.palette.c1, job.palette.c2, job.palette.c3 } : origAllColors[cat];
                    if (cat == SlotCategory.SkinDetails) viewer.SetPartColor(cat, ColorCode.Color1, c[0]);
                    else viewer.SetPartColor(cat, c[0], c[1], c[2]);
                }
                snap.CaptureVisibility();         // visibility AFTER equipping, BEFORE any animation sampling
            }

            /// <summary>All colours white, except colour number 'black' (0-based) which is black; black = -1 -> all white.</summary>
            void SetCols(SlotCategory cat, int n, int black)
            {
                Color c0 = black == 0 ? Color.black : Color.white, c1 = black == 1 ? Color.black : Color.white, c2 = black == 2 ? Color.black : Color.white;
                if (cat == SlotCategory.SkinDetails) viewer.SetPartColor(cat, ColorCode.Color1, c0);
                else viewer.SetPartColor(cat, c0, c1, c2);
            }
            static int Lum(Color32 p) { return (p.r * 30 + p.g * 59 + p.b * 11) / 100; }

            /// <summary>Recolourable item: W = render with white colours, Pk = region k black. rest = W - sum(Dk), mask channel k = Dk (Dk = W - Pk).</summary>
            void CaptureMasked(Job job, out Color32[] rest, out Color32[] mask)
            {
                var cat = selSlots[job.slotIndex].cat;
                SetCols(cat, job.nCol, -1);
                var w = CaptureLayer();
                var dk = new int[3][];
                for (int k = 0; k < job.nCol; k++)
                {
                    SetCols(cat, job.nCol, k);
                    var pk = CaptureLayer();
                    dk[k] = new int[w.Length];
                    for (int i = 0; i < w.Length; i++) dk[k][i] = Mathf.Max(0, Lum(w[i]) - Lum(pk[i]));
                }
                SetCols(cat, job.nCol, -1);
                rest = new Color32[w.Length]; mask = new Color32[w.Length];
                if (cat == SlotCategory.SkinDetails)
                {
                    // tattoo / scar = ink painted on the skin: no 'rest' layer (the skin is exported by Body skin); the mask keeps ONLY the ink,
                    // alpha = ink coverage, so the player can draw it in any colour on top of the skin
                    for (int i = 0; i < w.Length; i++)
                    {
                        float cov = Mathf.Clamp01(dk[0][i] / 255f);        // white ink vs black ink differ by alpha * 255
                        mask[i] = cov > 0.02f ? new Color32(255, 0, 0, (byte)(cov * w[i].a)) : default(Color32);
                    }
                    return;
                }
                for (int i = 0; i < w.Length; i++)
                {
                    int sum = 0; for (int k = 0; k < job.nCol; k++) sum += dk[k][i];
                    int keep = Mathf.Max(0, Lum(w[i]) - sum);
                    float scale = Lum(w[i]) > 0 ? (float)keep / Lum(w[i]) : 0f;
                    rest[i] = new Color32((byte)(w[i].r * scale), (byte)(w[i].g * scale), (byte)(w[i].b * scale), w[i].a);
                    mask[i] = new Color32((byte)Mathf.Min(255, dk[0][i]), (byte)(job.nCol > 1 ? Mathf.Min(255, dk[1][i]) : 0), (byte)(job.nCol > 2 ? Mathf.Min(255, dk[2][i]) : 0), w[i].a);
                }
            }

            /// <summary>Bind pose first (kills residual tilt from the previous clip), then sample the clip.</summary>
            void PoseFrame(AnimationClip clip, float t)
            {
                snap.RestorePose();
                snap.RestoreVisibility();
                root.localRotation = Quaternion.identity;
                clip.SampleAnimation(root.gameObject, t);
            }

            static float SampleTime(AnimationClip clip, int i, int n)
            {
                if (n <= 1 || clip.length <= 0f) return 0f;
                return clip.isLooping ? clip.length * i / n : clip.length * i / (n - 1);
            }

            // ------------------------------------------------------------ camera fit
            Bounds? ComputeFitBounds(List<Job> jobs)
            {
                Bounds? res = null;
                int total = jobs.Count, k = 0;
                foreach (var job in jobs)
                {
                    if (job.part && !s.fitIncludesItems) continue;
                    if (EditorUtility.DisplayCancelableProgressBar("CC2D → PixiJS", "Fitting camera…", (float)k++ / total))
                        throw new OperationCanceledException();
                    PrepareJob(job);
                    foreach (var clip in clipList)
                    {
                        for (int f = 0; f < N; f++)
                        {
                            PoseFrame(clip, SampleTime(clip, f, N));
                            foreach (var r in job.candidates)
                            {
                                if (!IsVisible(r)) continue;
                                var b = r.bounds;
                                if (b.size == Vector3.zero) continue;
                                if (res.HasValue) { var t = res.Value; t.Encapsulate(b); res = t; }
                                else res = b;
                            }
                        }
                    }
                }
                return res;
            }

            void CreateCamera()
            {
                camGO = new GameObject("__CC2DExportCamera") { hideFlags = HideFlags.HideAndDontSave };
                cam = camGO.AddComponent<Camera>();
                cam.enabled = false;
                cam.orthographic = true;
                cam.cullingMask = ~0;
                cam.clearFlags = CameraClearFlags.SolidColor;
                cam.backgroundColor = new Color(0, 0, 0, 0);
                cam.nearClipPlane = 0.01f;
                cam.farClipPlane = 100f;
                cam.allowMSAA = false;
                cam.allowHDR = false;
                cam.useOcclusionCulling = false;

                // ARGB32 + NO MSAA: ReadPixels on a multisampled RT often returns empty/black frames.
                rt = new RenderTexture(W, H, 24, RenderTextureFormat.ARGB32, RenderTextureReadWrite.sRGB);
                rt.antiAliasing = 1;
                rt.useMipMap = false;
                rt.autoGenerateMips = false;
                rt.filterMode = FilterMode.Bilinear;
                rt.Create();
                cam.targetTexture = rt;

                readTex = new Texture2D(W, H, TextureFormat.RGBA32, false, false);
            }

            // ------------------------------------------------------------ rendering
            Color32[] RenderPixels(Color bg)
            {
                var prev = RenderTexture.active;
                cam.targetTexture = rt;
                cam.backgroundColor = bg;
                RenderTexture.active = rt;
                GL.Clear(true, true, bg);                 // explicit clear: never rely on camera clear alone
                cam.Render();
                RenderTexture.active = rt;
                readTex.ReadPixels(new Rect(0, 0, W, H), 0, 0, false);
                var px = readTex.GetPixels32();
                RenderTexture.active = prev;
                return px;
            }

            Color32[] CaptureLayer()
            {
                if (s.alphaMode == AlphaMode.Direct)
                {
                    var px = RenderPixels(Color.clear);
                    for (int i = 0; i < px.Length; i++)       // Unity sprite shaders output premultiplied colour
                    {
                        byte a = px[i].a;
                        if (a == 0) { px[i] = default(Color32); continue; }
                        if (a == 255) continue;
                        px[i].r = (byte)Mathf.Min(255, px[i].r * 255 / a);
                        px[i].g = (byte)Mathf.Min(255, px[i].g * 255 / a);
                        px[i].b = (byte)Mathf.Min(255, px[i].b * 255 / a);
                    }
                    return px;
                }
                else
                {
                    // Difference matting: render on black and on white. Works for ANY blend mode.
                    var onBlack = RenderPixels(new Color(0, 0, 0, 1));
                    var onWhite = RenderPixels(new Color(1, 1, 1, 1));
                    var res = new Color32[onBlack.Length];
                    for (int i = 0; i < res.Length; i++)
                    {
                        int diff = (onWhite[i].r - onBlack[i].r) + (onWhite[i].g - onBlack[i].g) + (onWhite[i].b - onBlack[i].b);
                        int a = 255 - diff / 3;
                        if (a <= 2) continue;                         // transparent
                        if (a > 255) a = 255;
                        res[i] = new Color32(
                            (byte)Mathf.Min(255, onBlack[i].r * 255 / a),
                            (byte)Mathf.Min(255, onBlack[i].g * 255 / a),
                            (byte)Mathf.Min(255, onBlack[i].b * 255 / a),
                            (byte)a);
                    }
                    return res;
                }
            }

            static bool HasAlpha(Color32[] px)
            {
                for (int i = 0; i < px.Length; i++) if (px[i].a != 0) return true;
                return false;
            }

            void RenderClip(Job job, AnimationClip clip, string clipName)
            {
                int nBands = cuts0Count + 1;
                int sheetW = W * columns, sheetH = H * rows;
                var sheets = new Color32[nBands][];
                var msheets = new Color32[nBands][];

                for (int f = 0; f < N; f++)
                {
                    PoseFrame(clip, SampleTime(clip, f, N));
                    var cuts = ComputeCuts();

                    // bucket visible renderers by their REAL depth in this frame
                    var buckets = new List<Renderer>[nBands];
                    foreach (var r in job.candidates)
                    {
                        job.dbgCand++;
                        if (!IsVisible(r)) continue;
                        job.dbgVisible++;
                        int b = Mathf.Min(BandOf(cuts, Depth(r)), nBands - 1);
                        if (buckets[b] == null) buckets[b] = new List<Renderer>();
                        buckets[b].Add(r);
                    }

                    snap.DisableAllRenderers();                       // everything off (incl. FX / other layers)
                    for (int b = 0; b < nBands; b++)
                    {
                        if (buckets[b] == null) continue;
                        foreach (var r in buckets[b]) r.enabled = true;
                        Color32[] px, mpx = null;
                        if (job.masked && !inPortrait) CaptureMasked(job, out px, out mpx); else px = CaptureLayer();
                        foreach (var r in buckets[b]) r.enabled = false;
                        if (!HasAlpha(px) && (mpx == null || !HasAlpha(mpx))) continue;
                        job.dbgAlpha++;

                        if (sheets[b] == null) sheets[b] = new Color32[sheetW * sheetH];
                        Blit(sheets[b], sheetW, sheetH, f, px);
                        if (mpx != null) { if (msheets[b] == null) msheets[b] = new Color32[sheetW * sheetH]; Blit(msheets[b], sheetW, sheetH, f, mpx); }
                        if (!inPortrait) foreach (var r in buckets[b]) Register(job, b, r);
                    }
                }

                for (int b = 0; b < nBands; b++)
                {
                    if (sheets[b] == null) continue;                  // empty layer: no file at all
                    string rel = job.relDir + "/" + clipName + "_" + job.fileTag + bandNames[b] + ".png";
                    WritePng(sheets[b], sheetW, sheetH, rel);
                    Dictionary<string, string> m;
                    if (!job.files.TryGetValue(b, out m)) job.files[b] = m = new Dictionary<string, string>();
                    m[clipName] = rel;
                    if (msheets[b] != null)
                    {
                        string mrel = job.relDir + "/" + clipName + "_" + job.fileTag + bandNames[b] + "_mask.png";
                        WritePng(msheets[b], sheetW, sheetH, mrel);
                        Dictionary<string, string> mm;
                        if (!job.maskFiles.TryGetValue(b, out mm)) job.maskFiles[b] = mm = new Dictionary<string, string>();
                        mm[clipName] = mrel;
                    }
                }
            }

            void Blit(Color32[] sheet, int sheetW, int sheetH, int frame, Color32[] px)
            {
                int col = frame % columns, row = frame / columns;
                int x0 = col * W, y0 = sheetH - (row + 1) * H;       // Unity images are bottom-left origin
                for (int y = 0; y < H; y++)
                    Array.Copy(px, y * W, sheet, (y0 + y) * sheetW + x0, W);
            }

            void WritePng(Color32[] px, int w, int h, string rel)
            {
                var tex = new Texture2D(w, h, TextureFormat.RGBA32, false, false);
                try
                {
                    tex.SetPixels32(px);
                    byte[] bytes = tex.EncodeToPNG();
                    string full = Path.Combine(outDir, rel.Replace('/', Path.DirectorySeparatorChar));
                    Directory.CreateDirectory(Path.GetDirectoryName(full));
                    File.WriteAllBytes(full, bytes);
                }
                finally { Object.DestroyImmediate(tex); }
            }

            // ------------------------------------------------------------ depth statistics
            void Register(Job job, int band, Renderer r)
            {
                string id = job.ownerId + "_" + bandNames[band];
                LayerStat st;
                if (!stats.TryGetValue(id, out st))
                {
                    st = new LayerStat { id = id, slotId = job.slotId, tint = string.IsNullOrEmpty(job.tint) ? null : job.tint, band = band, rank = job.rank, slotOrder = job.slotIndex };
                    stats[id] = st;
                }
                long d = Depth(r);
                if (d < st.min) st.min = d;
                if (d > st.max) st.max = d;
                if (!st.depths.ContainsKey(r)) st.depths[r] = d;
                if (!rinfo.ContainsKey(r)) rinfo[r] = new KeyValuePair<string, long>(id, d);
            }

            /// <summary>
            /// Layer Z: first by depth band (guaranteed correct: bands are real depth intervals),
            /// inside a band the Base skin is the foundation, equipment goes above it, ordered by the median real depth of its renderers.
            /// </summary>
            void ComputeZ()
            {
                var ordered = stats.Values
                    .OrderBy(l => l.band)
                    .ThenBy(l => l.rank)
                    .ThenBy(l => l.Median())
                    .ThenBy(l => l.slotOrder)
                    .ToList();
                for (int i = 0; i < ordered.Count; i++) ordered[i].z = (i + 1) * 10;
            }

            /// <summary>
            /// Equipment sprites are children / siblings of the skin sprite they cover. For such related renderers the
            /// real Unity order is known exactly; report where the layer-level order disagrees with it.
            /// </summary>
            void Diagnose()
            {
                var items = rinfo.ToList();
                for (int i = 0; i < items.Count; i++)
                    for (int j = i + 1; j < items.Count; j++)
                    {
                        var a = items[i].Key; var b = items[j].Key;
                        string la = items[i].Value.Key, lb = items[j].Value.Key;
                        if (la == lb) continue;
                        var sa = stats[la]; var sb2 = stats[lb];
                        if (sa.band != sb2.band) continue;
                        bool related = a.transform.parent == b.transform || b.transform.parent == a.transform
                                       || (a.transform.parent && a.transform.parent == b.transform.parent);
                        if (!related) continue;
                        long da = items[i].Value.Value, db = items[j].Value.Value;
                        if (da == db) continue;
                        bool layerSaysABelow = sa.z < sb2.z;
                        bool realSaysABelow = da < db;
                        if (layerSaysABelow != realSaysABelow && warnings.Count < 60)
                            warnings.Add("Layer order mismatch: '" + PathOf(root, a.transform) + "' (depth " + da + ", layer " + la + ", z " + sa.z + ") vs '"
                                         + PathOf(root, b.transform) + "' (depth " + db + ", layer " + lb + ", z " + sb2.z
                                         + "). Add an 'Extra cut' between " + Math.Min(da, db) + " and " + Math.Max(da, db) + " or reorder in the player.");
                    }
            }

            // ------------------------------------------------------------ manifest
            void WriteManifest(List<Job> jobs, List<ItemRec> items, Bounds? fit)
            {
                float ppu = H / (2f * cam.orthographicSize);
                var camPos = cam.transform.position;
                var rootPos = root.position;
                float pivotX = W * 0.5f + (rootPos.x - camPos.x) * ppu;
                float pivotY = H * 0.5f - (rootPos.y - camPos.y) * ppu;

                var m = new JObj();
                m.Add("format", "cc2d-layers");
                m.Add("exporterBuild", ExporterBuild);
                m.Add("version", 4);
                m.Add("tintable", tintOn && skinSet.Count > 0);
                m.Add("character", viewer.name);
                m.Add("bodyType", viewer.bodyType.ToString());
                m.Add("frame", new JObj().Add("width", W).Add("height", H));
                m.Add("framesPerClip", N);
                m.Add("columns", columns);
                m.Add("rows", rows);
                m.Add("pixelsPerUnit", ppu);
                m.Add("pivot", new JObj().Add("x", pivotX).Add("y", pivotY));
                m.Add("alphaMode", s.alphaMode.ToString());
                m.Add("bands", bandNames.ToList());
                m.Add("cuts", firstFrameCuts.Select(c => (object)c).ToList());

                var anims = new List<object>();
                for (int i = 0; i < clipList.Count; i++)
                {
                    var c = clipList[i];
                    float span = c.isLooping ? N : Mathf.Max(1, N - 1);
                    float fps = c.length > 0 ? Mathf.Round(span / c.length * 10f) / 10f : 12f;
                    anims.Add(new JObj().Add("name", clipNames[i]).Add("clip", c.name).Add("frames", N)
                                         .Add("fps", Mathf.Clamp(fps, 1f, 60f)).Add("loop", c.isLooping).Add("length", c.length));
                }
                m.Add("animations", anims);
                if (focus != null)
                    m.Add("portrait", new JObj().Add("focus", new JObj().Add("x", focus[0]).Add("y", focus[1]).Add("w", focus[2]).Add("h", focus[3])));

                // layers (depth order = z, low → high)
                var layers = new List<object>();
                foreach (var l in stats.Values.OrderBy(x => x.z))
                    layers.Add(new JObj().Add("id", l.id).Add("slot", l.slotId).Add("band", bandNames[l.band]).Add("bandIndex", l.band)
                                         .Add("tint", l.tint).Add("z", l.z).Add("sortMin", l.min).Add("sortMax", l.max).Add("sortMedian", l.Median())
                                         .Add("renderers", l.depths.Count));
                m.Add("layers", layers);

                // base (skin + rest): files keyed by LAYER ID
                var baseFiles = new JObj();
                foreach (var j in jobs.Where(j => j.slotIndex < 0)) AddFiles(baseFiles, j);
                m.Add("base", new JObj().Add("id", "base").Add("label", "Base").Add("files", baseFiles));

                // slots
                var slots = new List<object>();
                for (int i = 0; i < selSlots.Count; i++)
                {
                    var list = new List<object>();
                    foreach (var rec in items.Where(x => x.slotIndex == i))
                    {
                        var files = new JObj();
                        foreach (var j in rec.jobs) AddFiles(files, j);
                        if (files.Count == 0) continue;                  // item renders nothing for the chosen clips
                        var wp = rec.part as Weapon;
                        var maskObj = new JObj();
                        foreach (var j in rec.jobs.Where(j => j.masked)) AddMaskFiles(maskObj, j);
                        var mj = rec.jobs.FirstOrDefault(j => j.masked);
                        var it = new JObj().Add("id", rec.id).Add("name", rec.name).Add("package", rec.package ?? "")
                                           .Add("weaponCategory", wp != null ? CatName(wp.weaponCategory) : "")
                                           .Add("layers", files.Select(kv => (object)kv.Key).ToList())
                                           .Add("files", files);
                        if (mj != null && maskObj.Count > 0)
                        {
                            var cols = origAllColors[selSlots[i].cat];
                            var defs = new List<object>();
                            for (int k = 0; k < mj.nCol; k++) defs.Add("#" + ColorUtility.ToHtmlStringRGB(cols[k]).ToLowerInvariant());
                            it.Add("colorable", mj.nCol).Add("defaultColors", defs).Add("masks", maskObj);
                        }
                        list.Add(it);
                    }
                    slots.Add(new JObj().Add("id", selSlots[i].id).Add("label", selSlots[i].label).Add("appearance", selSlots[i].appearance).Add("tab", selSlots[i].tab).Add("required", selSlots[i].required).Add("items", list));
                }
                m.Add("slots", slots);
                m.Add("warnings", warnings.Cast<object>().ToList());

                var sb = new StringBuilder();
                WriteJson(sb, m, 0);
                File.WriteAllText(Path.Combine(outDir, "manifest.json"), sb.ToString(), new UTF8Encoding(false));
            }

            /// <summary>files[layerId][clip] = relative png path</summary>
            void AddMaskFiles(JObj o, Job job)
            {
                foreach (var kv in job.maskFiles.OrderBy(k => k.Key))
                {
                    var per = new JObj();
                    foreach (var c in clipNames) { string p; if (kv.Value.TryGetValue(c, out p)) per.Add(c, p); }
                    o.Add(job.ownerId + "_" + bandNames[kv.Key], per);
                }
            }
            void AddFiles(JObj o, Job job)
            {
                foreach (var kv in job.files.OrderBy(k => k.Key))
                {
                    var per = new JObj();
                    foreach (var c in clipNames.Concat(new[] { "portrait" })) { string p; if (kv.Value.TryGetValue(c, out p)) per.Add(c, p); }
                    o.Add(job.ownerId + "_" + bandNames[kv.Key], per);
                }
            }

            // ------------------------------------------------------------ restore everything (runs in finally)
            public void Dispose()
            {
                if (disposed) return;
                disposed = true;
                try
                {
                    // 1) bind pose + original visibility of every Transform / Renderer
                    snapOrig.RestorePose();
                    snapOrig.RestoreVisibility();
                    // 2) original equipment (clear first so 2-handed/off-hand rules cannot interfere)
                    foreach (var d in selSlots) viewer.EquipPart(d.cat, (Part)null);
                    foreach (var d in selSlots)
                    {
                        Part p;
                        if (origParts.TryGetValue(d.cat, out p) && p) viewer.EquipPart(d.cat, p);
                    }
                    RestoreColors();
                    foreach (var kv in origAllColors)
                    {
                        if (origColors.ContainsKey(kv.Key)) continue;      // tinted slots are restored by RestoreColors
                        var d = selSlots.First(x => x.cat == kv.Key);
                        if (!d.palettable || s.palettes.Count == 0) continue;
                        if (kv.Key == SlotCategory.SkinDetails) viewer.SetPartColor(kv.Key, ColorCode.Color1, kv.Value[0]);
                        else viewer.SetPartColor(kv.Key, kv.Value[0], kv.Value[1], kv.Value[2]);
                    }
                    // 3) equipping may toggle objects (cape) / sprites: apply the original flags once more
                    snapOrig.RestorePose();
                    snapOrig.RestoreVisibility();
                    viewer.emoteAnimIndex = origEmoteIndex;
                    if (animator) animator.enabled = origAnimatorEnabled;
                }
                catch (Exception e) { Debug.LogException(e); }
                finally
                {
                    if (cam) cam.targetTexture = null;
                    RenderTexture.active = null;
                    if (rt) { rt.Release(); Object.DestroyImmediate(rt); }
                    if (camGO) Object.DestroyImmediate(camGO);
                    if (readTex) Object.DestroyImmediate(readTex);
                }
            }
        }
    }
}
