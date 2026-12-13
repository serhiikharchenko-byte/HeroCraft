// CC2D -> skeletal "rig" export for the Hero Craft PixiJS player.   Menu: Tools/CC2D/Export Rig (skeletal)
//
// Instead of rendering every clip into PNG sheets, this exports
//   * every sprite of every item ONCE (packed in one small atlas per item, plus the CC2D colour mask atlas),
//   * the rig: every drawable renderer with its fixed draw order, the skinned meshes (cape / skirt) with weights,
//   * per clip a track file: the 2x3 matrix of every renderer / bone per frame + which renderers are visible (per weapon loadout).
// The player rebuilds the hero from sprites and replays the clips exactly (no PNG per clip, any clip costs a few KB).
//
// Output:  <out>/[male|female]/rig.json, tracks/<clip>.json, items/<slot>/<item>.png (+ _m.png mask).  Format: docs/RIG_FORMAT.md
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using CharacterCreator2D;
using UnityEditor;
using UnityEngine;
using Object = UnityEngine.Object;

namespace CC2DPixiExport
{
#if UNITY_6000_7_OR_NEWER
    [Unity.Scripting.LifecycleManagement.NoAutoStaticsCleanup]      // editor window keeps static tables on purpose; silences UAL0010/UAL0013 of Unity 6.7
#endif
    public class CC2DRigExporter : EditorWindow
    {
        internal const string Build = "2026-12-13-rig7";

        sealed class SlotInfo
        {
            public string id, label, tab = ""; public SlotCategory cat; public bool appearance, required;
            public SlotInfo(string id, string label, SlotCategory cat, bool appearance = false) { this.id = id; this.label = label; this.cat = cat; this.appearance = appearance; }
        }
        static readonly SlotInfo[] Slots =
        {
            new SlotInfo("helmet", "Helmet", SlotCategory.Helmet), new SlotInfo("armor", "Armor", SlotCategory.Armor), new SlotInfo("pants", "Pants", SlotCategory.Pants),
            new SlotInfo("boots", "Boots", SlotCategory.Boots), new SlotInfo("gloves", "Gloves", SlotCategory.Gloves),
            new SlotInfo("mainhand", "MainHand", SlotCategory.MainHand), new SlotInfo("offhand", "OffHand", SlotCategory.OffHand),
            new SlotInfo("cape", "Cape", SlotCategory.Cape), new SlotInfo("skirt", "Skirt", SlotCategory.Skirt),
            new SlotInfo("hair", "Hair", SlotCategory.Hair, true), new SlotInfo("eyes", "Eyes", SlotCategory.Eyes, true), new SlotInfo("eyebrow", "Eyebrow", SlotCategory.Eyebrow, true),
            new SlotInfo("mouth", "Mouth", SlotCategory.Mouth, true), new SlotInfo("nose", "Nose", SlotCategory.Nose, true), new SlotInfo("ear", "Ear", SlotCategory.Ear, true),
            new SlotInfo("facialhair", "FacialHair", SlotCategory.FacialHair, true),
            new SlotInfo("bodyskin", "Body skin", SlotCategory.BodySkin, true) { tab = "body", required = true },
            new SlotInfo("skindetails", "Body accessory (tattoo/scar)", SlotCategory.SkinDetails, false),
        };
        static readonly string[] BaseLoadouts = { "none", "one", "two", "oneshield", "dual" };
        static string[] Loadouts = BaseLoadouts;                   // "everything" mode appends one loadout per extra weapon category (bow / rifle / ...), named after the enum value, lower-case
        static bool allStuff;                                      // true = no clip filter and bows / guns / rifles are exported too

        [SerializeField] CharacterViewer viewer;
        [SerializeField] bool bothBodies = true;
        [SerializeField] string outputFolder = "PixiRig";
        [SerializeField] int fps = 30;
        [SerializeField] int itemLimit = 0;                       // 0 = all
        [SerializeField] string excludeClips = "Rifle|Bow|Gun|Aim|Shot|Rapid|Swim|Climb|Crouch|Talk|Give|Receive|Push|Pull|Interact";
        [SerializeField] string includeOnly = "";                 // optional regex: only these clips
        [SerializeField] bool everything = true;                 // every clip + every weapon type CC2D has
        [SerializeField] bool exportMirrored = false;              // second pass with the CC2D character inversion switched on -> <body>_inv/
        [SerializeField] string mirrorMember = "";                 // name of the CharacterViewer member that inverts the character (see PROBE)
        [SerializeField] bool[] slotOn;
        Vector2 scroll;

        [MenuItem("Tools/CC2D/Export Rig (skeletal)")]
        public static void ShowWindow() { var w = GetWindow<CC2DRigExporter>("CC2D Rig"); w.minSize = new Vector2(430, 420); }

        void OnEnable() { if (slotOn == null || slotOn.Length != Slots.Length) { slotOn = new bool[Slots.Length]; for (int i = 0; i < slotOn.Length; i++) slotOn[i] = true; } }

        void OnGUI()
        {
            scroll = EditorGUILayout.BeginScrollView(scroll);
            EditorGUILayout.HelpBox("Skeletal export: sprites once + per-clip transform tracks. Run 'RIG PROBE' of the layer exporter first if unsure. Build " + Build, MessageType.Info);
            viewer = (CharacterViewer)EditorGUILayout.ObjectField("CharacterViewer", viewer, typeof(CharacterViewer), true);
            if (!viewer && Selection.activeGameObject) { var sel = Selection.activeGameObject.GetComponentInParent<CharacterViewer>(); if (sel && GUILayout.Button("Use selected: " + sel.name)) viewer = sel; }
            bothBodies = EditorGUILayout.ToggleLeft("Export BOTH genders (male/ + female/)", bothBodies);
            outputFolder = EditorGUILayout.TextField("Output folder", outputFolder);
            fps = EditorGUILayout.IntSlider(new GUIContent("Track fps", "30 is enough: the player interpolates"), fps, 10, 60);
            itemLimit = EditorGUILayout.IntField(new GUIContent("Items per slot (0 = all)", "Set 0 for the real export. 1-2 for a quick test."), itemLimit);
            everything = EditorGUILayout.ToggleLeft("EVERYTHING: all clips + all weapon types (ignores the skip list)", everything);
            exportMirrored = EditorGUILayout.ToggleLeft("Also export the INVERTED character (weapon in the other hand) to <body>_inv/", exportMirrored);
            using (new EditorGUI.DisabledScope(!exportMirrored)) mirrorMember = EditorGUILayout.TextField(new GUIContent("Inversion member", "Name of the field / property / method of CharacterViewer that flips the character. Press PROBE to list candidates. Empty = auto (first candidate found)."), mirrorMember);
            if (GUILayout.Button("PROBE: list inversion / animation members (see Console)")) Probe();
            excludeClips = EditorGUILayout.TextField(new GUIContent("Skip clips (regex)", "Clips whose name matches are not exported"), excludeClips);
            includeOnly = EditorGUILayout.TextField(new GUIContent("Only clips (regex, optional)", "Empty = all remaining clips"), includeOnly);
            EditorGUILayout.LabelField("Slots", EditorStyles.boldLabel);
            for (int i = 0; i < Slots.Length; i++) slotOn[i] = EditorGUILayout.ToggleLeft(Slots[i].label, slotOn[i]);
            using (new EditorGUI.DisabledScope(!viewer))
            {
                if (GUILayout.Button("EXPORT RIG", GUILayout.Height(34))) ExportAll();
            }
            EditorGUILayout.EndScrollView();
        }

        // ================================================================== helpers
        static bool IsDrawable(Renderer r) { return r is SpriteRenderer || r is MeshRenderer || r is SkinnedMeshRenderer; }
        static string PathOf(Transform root, Transform t) { var p = new List<string>(); for (var c = t; c && c != root; c = c.parent) p.Add(c.name); p.Reverse(); return string.Join("/", p.ToArray()); }
        static long Depth(Renderer r) { return (long)SortingLayer.GetLayerValueFromID(r.sortingLayerID) * 1000000L + r.sortingOrder; }
        static string Sanitize(string s) { if (string.IsNullOrEmpty(s)) return "unnamed"; var sb = new StringBuilder(); foreach (char c in s) sb.Append(char.IsLetterOrDigit(c) || c == '-' || c == '_' ? c : '_'); return sb.ToString(); }
        static string F(float v, int d) { return Math.Round(v, d).ToString("0.#########", CultureInfo.InvariantCulture); }
        static string Q(string s) { return "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }
        static bool Supports(Part p, BodyType bt) { return p && (p.supportedBody == null || !p.supportedBody.Any() || p.supportedBody.Contains(bt)); }
        static bool WeaponOk(Part p)
        {
            var w = p as Weapon; if (!w || allStuff) return true;
            return w.weaponCategory == WeaponCategory.OneHanded || w.weaponCategory == WeaponCategory.TwoHanded || w.weaponCategory == WeaponCategory.Shield;   // bows / guns / rifles are never exported
        }
        static string Hex(Color c) { return "#" + ColorUtility.ToHtmlStringRGB(c).ToLowerInvariant(); }

        /// <summary>"Everything" mode: extra link tables of SetupData (bow / gun / rifle ...) found by name, so those weapons draw too.</summary>
        static IEnumerable<string> ExtraWeaponLinks()
        {
            var res = new List<string>(); if (!allStuff) return res;
            foreach (var m in typeof(SetupData).GetMembers(BF))
            {
                if (!Regex.IsMatch(m.Name, "bow|gun|rifle|arrow|quiver", RegexOptions.IgnoreCase)) continue;
                object val = null;
                try { var f = m as System.Reflection.FieldInfo; var pr = m as System.Reflection.PropertyInfo; if (f != null && f.IsStatic) val = f.GetValue(null); else if (pr != null && pr.GetIndexParameters().Length == 0 && pr.GetGetMethod(true) != null && pr.GetGetMethod(true).IsStatic) val = pr.GetValue(null, null); } catch { }
                if (val == null) continue;
                var str = val as string; if (str != null) { res.Add(str); continue; }
                var d = val as System.Collections.IDictionary; if (d != null) { foreach (var x in d.Values) if (x is string) res.Add((string)x); continue; }
                var en = val as System.Collections.IEnumerable; if (en != null) foreach (var x in en) if (x is string) res.Add((string)x);
            }
            return res;
        }

        /// <summary>Renderers owned by a slot: the official CC2D link tables (no name filters).</summary>
        static IEnumerable<string> LinkPaths(SlotCategory c)
        {
            switch (c)
            {
                case SlotCategory.MainHand: return SetupData.rWeaponLink.Values.Concat(ExtraWeaponLinks());
                case SlotCategory.OffHand: return SetupData.lWeaponLink.Values.Concat(SetupData.shieldLink.Values).Concat(ExtraWeaponLinks());      // bows are not used
                case SlotCategory.Cape: return new[] { SetupData.capeLink };
                case SlotCategory.Skirt: return new[] { SetupData.skirtLink };
                default:
                    Dictionary<string, string> d;
                    return SetupData.partLinks.TryGetValue(c, out d) ? (IEnumerable<string>)d.Values : new string[0];
            }
        }

        static Color32[] ReadTexture(Texture tex, bool linear, out int w, out int h)
        {
            w = tex.width; h = tex.height;
            var rt = RenderTexture.GetTemporary(w, h, 0, RenderTextureFormat.ARGB32, linear ? RenderTextureReadWrite.Linear : RenderTextureReadWrite.sRGB);
            var prev = RenderTexture.active;
            var t2 = new Texture2D(w, h, TextureFormat.RGBA32, false, linear);
            try
            {
                Graphics.Blit(tex, rt); RenderTexture.active = rt;
                t2.ReadPixels(new Rect(0, 0, w, h), 0, 0);
                return t2.GetPixels32();
            }
            finally { RenderTexture.active = prev; RenderTexture.ReleaseTemporary(rt); Object.DestroyImmediate(t2); }
        }

        // crop a rect given in the sprite's texture space from a texture of another resolution (nearest sampling), output w*h
        static Color32[] CropScaled(Color32[] src, int sw, int sh, float sx, float sy, int x, int y, int w, int h)
        {
            var o = new Color32[w * h];
            for (int j = 0; j < h; j++)
            {
                int py = Mathf.Clamp((int)((y + j + 0.5f) * sy), 0, sh - 1);
                for (int i = 0; i < w; i++) { int px = Mathf.Clamp((int)((x + i + 0.5f) * sx), 0, sw - 1); o[j * w + i] = src[py * sw + px]; }
            }
            return o;
        }
        static Color32[] Crop(Color32[] src, int sw, int sh, int x, int y, int w, int h)
        {
            var o = new Color32[w * h];
            for (int j = 0; j < h; j++)
            {
                int sy = y + j; if (sy < 0 || sy >= sh) continue;
                for (int i = 0; i < w; i++) { int sx = x + i; if (sx < 0 || sx >= sw) continue; o[j * w + i] = src[sy * sw + sx]; }
            }
            return o;
        }

        static void WritePng(string path, Color32[] px, int w, int h)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            var t = new Texture2D(w, h, TextureFormat.RGBA32, false, false);
            try { t.SetPixels32(px); File.WriteAllBytes(path, t.EncodeToPNG()); } finally { Object.DestroyImmediate(t); }
        }

        sealed class Mini
        {
            Transform[] ts; Vector3[] pos; Quaternion[] rot; Vector3[] scl; bool[] active; Renderer[] rs; bool[] enabled;
            public static Mini Capture(Transform root)
            {
                var m = new Mini(); m.ts = root.GetComponentsInChildren<Transform>(true); m.rs = root.GetComponentsInChildren<Renderer>(true);
                m.pos = new Vector3[m.ts.Length]; m.rot = new Quaternion[m.ts.Length]; m.scl = new Vector3[m.ts.Length];
                for (int i = 0; i < m.ts.Length; i++) { m.pos[i] = m.ts[i].localPosition; m.rot[i] = m.ts[i].localRotation; m.scl[i] = m.ts[i].localScale; }
                m.Vis(); return m;
            }
            public void Vis() { active = new bool[ts.Length]; for (int i = 0; i < ts.Length; i++) active[i] = ts[i] && ts[i].gameObject.activeSelf; enabled = new bool[rs.Length]; for (int i = 0; i < rs.Length; i++) enabled[i] = rs[i] && rs[i].enabled; }
            public void RestorePose() { for (int i = 0; i < ts.Length; i++) if (ts[i]) { ts[i].localPosition = pos[i]; ts[i].localRotation = rot[i]; ts[i].localScale = scl[i]; } }
            public void RestoreVis() { for (int i = 0; i < ts.Length; i++) if (ts[i] && ts[i].gameObject.activeSelf != active[i]) ts[i].gameObject.SetActive(active[i]); for (int i = 0; i < rs.Length; i++) if (rs[i]) rs[i].enabled = enabled[i]; }
        }

        sealed class Crop2
        {
            public int rid; public Color32[] px, mpx; public int w, h; public float pvx, pvy, ppu; public int x, y;
        }

        /// <summary>Shelf-pack crops into one atlas (+ same-layout mask atlas). y of every crop is written in PNG (top-left) coordinates.</summary>
        static void Pack(List<Crop2> list, out Color32[] atlas, out Color32[] mask, out int aw, out int ah)
        {
            atlas = null; mask = null; aw = ah = 0;
            if (list.Count == 0) return;
            int total = 0, maxW = 0; foreach (var c in list) { total += (c.w + 2) * (c.h + 2); maxW = Mathf.Max(maxW, c.w + 2); }
            int W = Mathf.Max(maxW, 64); while (W < Mathf.Sqrt(total * 1.15f) && W < 2048) W *= 2; W = Mathf.Max(W, maxW);
            var order = list.OrderByDescending(c => c.h).ToList();
            int cx = 0, cy = 0, rowH = 0;
            foreach (var c in order)
            {
                if (cx + c.w + 2 > W) { cx = 0; cy += rowH; rowH = 0; }
                c.x = cx + 1; c.y = cy + 1; cx += c.w + 2; rowH = Mathf.Max(rowH, c.h + 2);
            }
            int H = cy + rowH; aw = W; ah = H;
            atlas = new Color32[W * H]; bool anyMask = list.Any(c => c.mpx != null); mask = anyMask ? new Color32[W * H] : null;
            foreach (var c in list)
                for (int j = 0; j < c.h; j++)
                    for (int i = 0; i < c.w; i++)
                    {
                        int di = (c.y + j) * W + (c.x + i);
                        atlas[di] = c.px[j * c.w + i];
                        if (mask != null && c.mpx != null) mask[di] = c.mpx[j * c.w + i];
                    }
            foreach (var c in list) c.y = H - (c.y + c.h);        // Unity rows are bottom-up; PNG rows are top-down
        }

        // ================================================================== export
        static readonly System.Reflection.BindingFlags BF = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.FlattenHierarchy;
        static readonly Regex MirrorRe = new Regex("flip|mirror|invert|inverse|reverse|swap|facing|direction|handed", RegexOptions.IgnoreCase);

        IEnumerable<KeyValuePair<object, System.Reflection.MemberInfo>> MirrorCandidates()
        {
            if (!viewer) yield break;
            var targets = new List<object> { viewer }; targets.AddRange(viewer.GetComponents<Component>().Where(c => c && c != viewer).Cast<object>());
            foreach (var t in targets) foreach (var m in t.GetType().GetMembers(BF))
            {
                if (!MirrorRe.IsMatch(m.Name) || m is Type) continue;
                if (m is System.Reflection.MethodInfo mi && (mi.IsSpecialName || mi.IsGenericMethod)) continue;
                yield return new KeyValuePair<object, System.Reflection.MemberInfo>(t, m);
            }
        }

        void Probe()
        {
            var sb = new StringBuilder("[CC2D-RIG] PROBE (send this list to the developer)\nCharacterViewer members that look like inversion / facing:\n");
            foreach (var kv in MirrorCandidates()) sb.AppendLine("  " + kv.Key.GetType().Name + "." + kv.Value.MemberType + " " + kv.Value);
            sb.AppendLine("ALL public members declared by CharacterViewer and its CC2D base classes:");
            if (viewer) for (var t = viewer.GetType(); t != null && t != typeof(MonoBehaviour) && t != typeof(Behaviour) && t != typeof(Component) && t != typeof(Object); t = t.BaseType)
                foreach (var m in t.GetMembers(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.DeclaredOnly))
                { if (m is System.Reflection.MethodInfo mi2 && mi2.IsSpecialName) continue; if (m is Type) continue; sb.AppendLine("  [" + t.Name + "] " + m.MemberType + " " + m); }
            sb.AppendLine("Types of the CC2D assembly whose name hints at inversion / flipping:");
            if (viewer) foreach (var t in viewer.GetType().Assembly.GetTypes().Where(t => MirrorRe.IsMatch(t.Name) || t.Name.IndexOf("Inver", StringComparison.OrdinalIgnoreCase) >= 0)) sb.AppendLine("  " + t.FullName);
            sb.AppendLine("SetupData members that mention bow / gun / rifle / weapon / link:");
            foreach (var m in typeof(SetupData).GetMembers(BF)) if (Regex.IsMatch(m.Name, "bow|gun|rifle|weapon|link|arrow", RegexOptions.IgnoreCase) && !(m is System.Reflection.MethodInfo)) sb.AppendLine("  " + m.MemberType + " " + m);
            sb.AppendLine("Animator clips (" + (viewer ? "" : "no viewer") + "):");
            var an = viewer ? viewer.GetComponent<Animator>() : null;
            if (an && an.runtimeAnimatorController) foreach (var c in an.runtimeAnimatorController.animationClips.Where(c => c).Select(c => c.name).Distinct().OrderBy(x => x)) sb.AppendLine("  " + c);
            sb.AppendLine("WeaponCategory values: " + string.Join(", ", Enum.GetNames(typeof(WeaponCategory))));
            Debug.Log(sb.ToString());
        }

        /// <summary>Switch the CC2D inversion on / off by member name (field, property, or method with no argument / one bool). Returns a description, or null when nothing was found.</summary>
        string SetMirror(bool on)
        {
            foreach (var kv in MirrorCandidates())
            {
                var m = kv.Value; if (!string.IsNullOrEmpty(mirrorMember) && !string.Equals(m.Name, mirrorMember, StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    var f = m as System.Reflection.FieldInfo; if (f != null && f.FieldType == typeof(bool)) { f.SetValue(f.IsStatic ? null : kv.Key, on); return "field " + m.Name; }
                    var pr = m as System.Reflection.PropertyInfo; if (pr != null && pr.PropertyType == typeof(bool) && pr.CanWrite) { pr.SetValue(kv.Key, on, null); return "property " + m.Name; }
                    var me = m as System.Reflection.MethodInfo; if (me != null)
                    {
                        var ps = me.GetParameters();
                        if (ps.Length == 1 && ps[0].ParameterType == typeof(bool)) { me.Invoke(me.IsStatic ? null : kv.Key, new object[] { on }); return "method " + m.Name + "(" + on + ")"; }
                        if (ps.Length == 0 && !string.IsNullOrEmpty(mirrorMember)) { me.Invoke(me.IsStatic ? null : kv.Key, null); return "method " + m.Name + "()"; }
                    }
                }
                catch (Exception e) { Debug.LogWarning("[CC2D-RIG] inversion via " + m.Name + " failed: " + e.Message); }
            }
            return null;
        }

        void ExportAll()
        {
            if (!viewer || EditorUtility.IsPersistent(viewer) || !viewer.transform.Find("Root")) { EditorUtility.DisplayDialog("CC2D Rig", "Assign a CharacterViewer instance from the scene (with a built 'Root').", "OK"); return; }
            string rootOut = Path.GetFullPath(Path.IsPathRooted(outputFolder) ? outputFolder : Path.Combine(Directory.GetParent(Application.dataPath).FullName, outputFolder));
            var bodies = bothBodies ? new[] { BodyType.Male, BodyType.Female } : new[] { viewer.bodyType };
            var origBody = viewer.bodyType; var origParts = new Dictionary<SlotCategory, Part>();
            foreach (SlotCategory c in Enum.GetValues(typeof(SlotCategory))) { try { origParts[c] = viewer.slots[c].assignedPart; } catch { } }
            var animator = viewer.GetComponent<Animator>(); bool animWas = animator && animator.enabled;
            var log = new StringBuilder(); allStuff = everything;
            Loadouts = BaseLoadouts;
            if (everything) Loadouts = BaseLoadouts.Concat(Enum.GetValues(typeof(WeaponCategory)).Cast<WeaponCategory>().Where(w => w != WeaponCategory.OneHanded && w != WeaponCategory.TwoHanded && w != WeaponCategory.Shield).Select(w => w.ToString().ToLowerInvariant())).ToArray();
            try
            {
                for (int pass = 0; pass < (exportMirrored ? 2 : 1); pass++)
                foreach (var bt in bodies)
                {
                    if (pass == 1) { var how = SetMirror(true); if (how == null) { log.AppendLine("INVERSION: no usable member found - press PROBE, then type its name into 'Inversion member'. Inverted pass skipped."); break; } log.AppendLine("INVERSION via " + how); }
                    if (viewer.bodyType != bt) viewer.SetBodyType(bt);
                    if (!viewer.transform.Find("Root")) throw new Exception("Switching to " + bt + " did not build the rig.");
                    if (animator) animator.enabled = false;
                    string dir = bothBodies ? Path.Combine(rootOut, bt.ToString().ToLowerInvariant() + (pass == 1 ? "_inv" : "")) : (pass == 1 ? rootOut + "_inv" : rootOut);
                    new Body(this, bt, dir).Run(log);
                    if (pass == 1) SetMirror(false);
                }
                Debug.Log("[CC2D-RIG] done.\n" + log);
                EditorUtility.RevealInFinder(rootOut);
            }
            catch (OperationCanceledException) { Debug.LogWarning("[CC2D-RIG] cancelled."); }
            catch (Exception e) { Debug.LogException(e); EditorUtility.DisplayDialog("CC2D Rig", "Export failed:\n" + e.Message, "OK"); }
            finally
            {
                EditorUtility.ClearProgressBar();
                try
                {
                    if (viewer && viewer.bodyType != origBody) viewer.SetBodyType(origBody);
                    if (viewer) { foreach (var s in Slots) viewer.EquipPart(s.cat, (Part)null); foreach (var kv in origParts) if (kv.Value) viewer.EquipPart(kv.Key, kv.Value); }
                    if (animator) animator.enabled = animWas;
                    if (exportMirrored) SetMirror(false);
                }
                catch (Exception e) { Debug.LogException(e); }
            }
        }

        sealed class Rend { public int id; public Renderer r; public string path, kind, slot = "base", tint; public int z; }
        sealed class ItemOut { public string id, name, pkg, wcat = "", atlas, mask; public int colorable; public List<Crop2> crops = new List<Crop2>(); public int aw, ah; public string warn; }

        sealed class Body
        {
            readonly CC2DRigExporter s; readonly BodyType bt; readonly string dir; readonly CharacterViewer v; readonly Transform root;
            readonly List<Rend> rends = new List<Rend>(); readonly Dictionary<Renderer, Rend> byR = new Dictionary<Renderer, Rend>();
            readonly HashSet<Renderer> skinSet = new HashSet<Renderer>();
            readonly List<Transform> bones = new List<Transform>();
            readonly List<Transform> nodes = new List<Transform>(); readonly Dictionary<Transform, int> nodeIdx = new Dictionary<Transform, int>(); string segmentsJson = "[]"; float fkError;
            readonly Dictionary<SlotCategory, HashSet<Renderer>> tintSet = new Dictionary<SlotCategory, HashSet<Renderer>>();
            readonly List<string> warnings = new List<string>();
            int resampled;
            Mini snap;

            public Body(CC2DRigExporter s, BodyType bt, string dir) { this.s = s; this.bt = bt; this.dir = dir; v = s.viewer; root = v.transform; }

            void Progress(string m, float p) { if (EditorUtility.DisplayCancelableProgressBar("CC2D rig " + bt, m, p)) throw new OperationCanceledException(); }

            public void Run(StringBuilder log)
            {
                Directory.CreateDirectory(dir);
                snap = Mini.Capture(root);
                foreach (var sl in Slots) v.EquipPart(sl.cat, (Part)null);
                snap.Vis();
                BuildRenderers();
                BuildNodes();
                var sb = new StringBuilder();
                var slotsJson = new List<string>();
                int slotIdx = 0, itemsTotal = 0;

                // ---- base (renderers that belong to no slot), with every slot empty
                var baseItem = ExportItem(null, null, "base", "Base", "Base");
                var baseJson = ItemJson(baseItem);

                // ---- slots
                foreach (var sl in Slots)
                {
                    if (!s.slotOn[Array.IndexOf(Slots, sl)]) continue;
                    var parts = (PartList.Static.FindParts(sl.cat) ?? new List<Part>()).Where(p => Supports(p, bt) && WeaponOk(p)).ToList();
                    if (s.itemLimit > 0) parts = parts.Take(s.itemLimit).ToList();
                    var ids = new HashSet<string>(); var items = new List<string>();
                    int k = 0;
                    foreach (var p in parts)
                    {
                        Progress(sl.label + " / " + p.name, (slotIdx + k++ / (float)Math.Max(1, parts.Count)) / Slots.Length);
                        string id = p.name; string sid = Sanitize(id); int n = 2; while (!ids.Add(sid.ToLowerInvariant())) sid = Sanitize(id) + "_" + n++;
                        var it = ExportItem(sl, p, sid, p.name, p.packageName);
                        if (it.crops.Count == 0) { warnings.Add("Item '" + sl.id + "/" + sid + "' exported NO sprites (nothing drew when equipped)."); continue; }
                        items.Add(ItemJson(it)); itemsTotal++;
                    }
                    foreach (var q in Slots) v.EquipPart(q.cat, (Part)null);
                    if (items.Count == 0) warnings.Add("Slot '" + sl.id + "' exported NOTHING (" + parts.Count + " parts for body " + bt + ").");
                    slotsJson.Add("{\"id\":" + Q(sl.id) + ",\"label\":" + Q(sl.label) + ",\"appearance\":" + (sl.appearance ? "true" : "false") + ",\"tab\":" + Q(sl.tab) + ",\"required\":" + (sl.required ? "true" : "false") + ",\"items\":[" + string.Join(",", items.ToArray()) + "]}");
                    slotIdx++;
                }

                // ---- facial emotes (Blink / Attack / Hurt / Talk): the eyebrow / eyes / nose / mouth / ear parts CC2D swaps in; the player swaps sprites
                var emoJson = new List<string>();
                try
                {
                    foreach (var emo in new[] { EmotionType.Blink, EmotionType.Attack, EmotionType.Hurt, EmotionType.Talk })
                    {
                        var ei = v.emotes != null ? v.emotes.getIndex(emo) : null; if (ei == null) continue;
                        var per = new List<string>();
                        foreach (var sl in Slots)
                        {
                            if (sl.cat != SlotCategory.Eyebrow && sl.cat != SlotCategory.Eyes && sl.cat != SlotCategory.Nose && sl.cat != SlotCategory.Mouth && sl.cat != SlotCategory.Ear) continue;
                            Part ep = ei.getPart(sl.cat); if (ep == null || !Supports(ep, bt)) continue;
                            var it = ExportItem(sl, ep, "emo_" + emo + "_" + sl.id, ep.name, ep.packageName);
                            foreach (var q in Slots) v.EquipPart(q.cat, (Part)null);
                            if (it.crops.Count == 0) continue;
                            per.Add(Q(sl.id) + ":" + ItemJson(it));
                        }
                        if (per.Count > 0) emoJson.Add(Q(emo.ToString()) + ":{" + string.Join(",", per.ToArray()) + "}");
                    }
                }
                catch (Exception e) { warnings.Add("Emotes: " + e.GetType().Name + " " + e.Message); }
                log.AppendLine(bt + ": " + emoJson.Count + " facial emotes exported");

                // ---- clips (tracks)
                var clipsJson = ExportClips();

                // ---- rig.json
                sb.Append("{\"format\":\"cc2d-rig\",\"version\":2,\"exporterBuild\":" + Q(Build) + ",\"bodyType\":" + Q(bt.ToString()) + ",\"fps\":" + s.fps);
                sb.Append(",\"ppu\":" + F(MostCommonPpu(), 3));
                sb.Append(",\"loadouts\":[" + string.Join(",", Loadouts.Select(Q).ToArray()) + "]");
                sb.Append(",\"renderers\":[");
                sb.Append(string.Join(",", rends.Select(r => "{\"id\":" + r.id + ",\"node\":" + (nodeIdx.ContainsKey(r.r.transform) ? nodeIdx[r.r.transform] : -1) + ",\"name\":" + Q(r.r.name) + ",\"path\":" + Q(r.path) + ",\"kind\":" + Q(r.kind) + ",\"slot\":" + Q(r.slot) + ",\"tint\":" + (r.tint == null ? "null" : Q(r.tint)) + "}").ToArray()));
                sb.Append("],\"bones\":[" + string.Join(",", bones.Select((b, i) => "{\"id\":" + i + ",\"node\":" + (nodeIdx.ContainsKey(b) ? nodeIdx[b] : -1) + ",\"path\":" + Q(PathOf(root, b)) + "}").ToArray()) + "]");
                sb.Append(",\"nodes\":[" + string.Join(",", nodes.Select((n, i) => { int pi3; return "{\"id\":" + i + ",\"parent\":" + (n.parent && nodeIdx.TryGetValue(n.parent, out pi3) ? pi3 : -1) + ",\"path\":" + Q(PathOf(root, n)) + "}"; }).ToArray()) + "]");
                sb.Append(",\"segments\":" + segmentsJson);
                sb.Append(",\"meshes\":{" + string.Join(",", rends.Where(r => r.kind == "skinned").Select(MeshJson).ToArray()) + "}");
                sb.Append(",\"base\":" + baseJson);
                sb.Append(",\"slots\":[" + string.Join(",", slotsJson.ToArray()) + "]");
                sb.Append(",\"emotes\":{" + string.Join(",", emoJson.ToArray()) + "}");
                sb.Append(",\"fx\":" + fxJson);
                sb.Append(",\"clips\":[" + string.Join(",", clipsJson.ToArray()) + "]");
                sb.Append(",\"warnings\":[" + string.Join(",", warnings.Select(Q).ToArray()) + "]}");
                File.WriteAllText(Path.Combine(dir, "rig.json"), sb.ToString(), new UTF8Encoding(false));
                log.AppendLine(bt + ": " + rends.Count + " renderers, " + bones.Count + " bones, " + itemsTotal + " items, " + clipsJson.Count + " clips, " + warnings.Count + " warnings, " + resampled + " masks resampled -> " + dir);
                foreach (var w in warnings.Take(40)) log.AppendLine("   ! " + w);
                snap.RestorePose(); snap.RestoreVis();
            }

            float MostCommonPpu()
            {
                var g = rends.Where(r => r.r is SpriteRenderer && ((SpriteRenderer)r.r).sprite).GroupBy(r => ((SpriteRenderer)r.r).sprite.pixelsPerUnit).OrderByDescending(x => x.Count()).FirstOrDefault();
                return g != null ? g.Key : 100f;
            }

            // ---------------------------------------------------------- skeleton nodes (hierarchy for forward kinematics) + body sliders
            void BuildNodes()
            {
                nodes.Clear(); nodeIdx.Clear();
                var seeds = new List<Transform>();
                foreach (var rd in rends) seeds.Add(rd.r.transform);
                seeds.AddRange(bones);
                var segs = new List<SegmentData>();
                try { var btd = v.setupData != null && v.setupData.bodyTypeData != null ? v.setupData.bodyTypeData.Find(d => d.bodyType == bt) : null; if (btd != null && btd.segmentDatas != null) segs = btd.segmentDatas; } catch (Exception e) { warnings.Add("Body sliders: " + e.Message); }
                foreach (var sg in segs)
                {
                    foreach (var o in sg.scaledObjects ?? new List<ScaledObjectData>()) { var t = root.Find(o.objectPath); if (t) seeds.Add(t); else warnings.Add("Slider " + sg.segmentType + ": object not found " + o.objectPath); }
                    foreach (var o in sg.positionedObjects ?? new List<PositionedObjectData>()) { var t = root.Find(o.objectPath); if (t) seeds.Add(t); else warnings.Add("Slider " + sg.segmentType + ": object not found " + o.objectPath); }
                }
                var set = new HashSet<Transform>();
                foreach (var t in seeds) for (var c = t; c && c != root; c = c.parent) set.Add(c);
                Func<Transform, int> depth = t => { int d = 0; for (var c = t; c && c != root; c = c.parent) d++; return d; };
                foreach (var t in set.OrderBy(depth).ThenBy(t => PathOf(root, t))) { nodeIdx[t] = nodes.Count; nodes.Add(t); }
                Func<Vector2, string> V2 = a => "[" + F(a.x, 4) + "," + F(a.y, 4) + "]";
                Func<string, int> NI = path => { var t = root.Find(path); int i; return t && nodeIdx.TryGetValue(t, out i) ? i : -1; };
                var sj = new List<string>();
                foreach (var sg in segs)
                {
                    var sc = (sg.scaledObjects ?? new List<ScaledObjectData>()).Where(o => NI(o.objectPath) >= 0).Select(o => "{\"node\":" + NI(o.objectPath) + ",\"def\":" + V2(o.defScale) + ",\"min\":" + V2(o.minScale) + ",\"max\":" + V2(o.maxScale) + "}").ToArray();
                    var ps = (sg.positionedObjects ?? new List<PositionedObjectData>()).Where(o => NI(o.objectPath) >= 0).Select(o => "{\"node\":" + NI(o.objectPath) + ",\"def\":" + V2(o.defaultPos) + ",\"sx\":" + (o.scaleX ? 1 : 0) + ",\"minX\":" + V2(o.minPosX) + ",\"maxX\":" + V2(o.maxPosX) + ",\"sy\":" + (o.scaleY ? 1 : 0) + ",\"minY\":" + V2(o.minPosY) + ",\"maxY\":" + V2(o.maxPosY) + "}").ToArray();
                    sj.Add("{\"type\":" + Q(sg.segmentType.ToString()) + ",\"symmetrical\":" + (sg.symmetrical ? "true" : "false") + ",\"scaled\":[" + string.Join(",", sc) + "],\"positioned\":[" + string.Join(",", ps) + "]}");
                }
                segmentsJson = "[" + string.Join(",", sj.ToArray()) + "]";
                if (segs.Count == 0) warnings.Add("No body slider data (segmentDatas) for " + bt + ": sliders will not be available.");
            }
            // 2x3 affine of a local transform, and affine products (for the forward-kinematics self check)
            static float[] LocalAff(Transform t) { var m = Matrix4x4.TRS(t.localPosition, t.localRotation, t.localScale); return new[] { m.m00, m.m10, m.m01, m.m11, m.m03, m.m13 }; }
            static float[] Mul2(float[] A, float[] B) { return new[] { A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1], A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3], A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5] }; }

            // ---------------------------------------------------------- renderer table
            void BuildRenderers()
            {
                var fx = new List<Transform>();
                foreach (var p in SetupData.weaponFXLinks.Values.Concat(SetupData.muzzleFXLinks.Values).Concat(new[] { SetupData.arrowLink, "Root/FX" })) { var t = root.Find(p); if (t) fx.Add(t); }
                if (v.skins != null) foreach (var r in v.skins) if (r) skinSet.Add(r);
                var all = root.GetComponentsInChildren<Renderer>(true).Where(r => IsDrawable(r) && !fx.Any(f => r.transform.IsChildOf(f)) && (allStuff || !SetupData.bowLink.Values.Any(p => root.Find(p) == r.transform))).ToList();     // bow renderers are skipped unless EVERYTHING is on
                var owner = new Dictionary<Renderer, string>();
                foreach (var sl in Slots)
                {
                    var set = new HashSet<Renderer>();
                    List<string> tp; if (SetupData.colorableSpriteLinks.TryGetValue(sl.cat, out tp)) foreach (var p in tp) { var t = root.Find(p); var r = t ? t.GetComponent<Renderer>() : null; if (r) set.Add(r); }
                    tintSet[sl.cat] = set;
                    if (sl.cat == SlotCategory.SkinDetails) continue;
                    foreach (var p in LinkPaths(sl.cat)) { var t = root.Find(p); var r = t ? t.GetComponent<Renderer>() : null; if (r && all.Contains(r) && !owner.ContainsKey(r)) owner[r] = sl.id; }
                }
                var sorted = all.Select((r, i) => new { r, i }).OrderBy(x => Depth(x.r)).ThenBy(x => x.i).Select(x => x.r).ToList();
                int id = 0;
                foreach (var r in sorted)
                {
                    var rd = new Rend { id = id++, r = r, path = PathOf(root, r.transform), kind = r is SkinnedMeshRenderer ? "skinned" : r is MeshRenderer ? "mesh" : "sprite", z = id };
                    string o; rd.slot = owner.TryGetValue(r, out o) ? o : "base";
                    rd.tint = skinSet.Contains(r) ? "skin" : (tintSet.Values.Any(x => x.Contains(r)) ? "slot" : null);
                    rends.Add(rd); byR[r] = rd;
                    var smr = r as SkinnedMeshRenderer;
                    if (smr && smr.bones != null) foreach (var b in smr.bones) if (b && !bones.Contains(b)) bones.Add(b);
                }
                if (rends.Any(r => r.kind == "mesh")) warnings.Add("Plain MeshRenderers found (" + string.Join(", ", rends.Where(r => r.kind == "mesh").Select(r => r.path).ToArray()) + "): not supported, they will not be drawn by the rig player.");
                // z must be the sorted rank; renderers with equal depth keep hierarchy order
                for (int i = 0; i < rends.Count; i++) rends[i].z = i;
            }

            // ---------------------------------------------------------- skinned mesh (cape / skirt)
            string MeshJson(Rend rd)
            {
                var smr = (SkinnedMeshRenderer)rd.r; var m = smr.sharedMesh;
                if (!m) return Q(rd.id.ToString()) + ":null";
                var verts = m.vertices; var uv = m.uv; var tris = m.triangles; var bw = m.boneWeights; var bind = m.bindposes;
                var sb = new StringBuilder();
                sb.Append(Q(rd.id.ToString()) + ":{\"verts\":[" + string.Join(",", verts.Select(p => F(p.x, 4) + "," + F(p.y, 4)).ToArray()) + "]");
                sb.Append(",\"uvs\":[" + string.Join(",", uv.Select(p => F(p.x, 4) + "," + F(p.y, 4)).ToArray()) + "]");
                sb.Append(",\"tris\":[" + string.Join(",", tris.Select(t => t.ToString()).ToArray()) + "]");
                // 4 influences per vertex: boneIndexInRig, weight
                Func<int, int> bi = local => { var t = smr.bones != null && local >= 0 && local < smr.bones.Length ? smr.bones[local] : null; return t ? bones.IndexOf(t) : -1; };
                sb.Append(",\"bw\":[" + string.Join(",", bw.Select(w => bi(w.boneIndex0) + "," + F(w.weight0, 4) + "," + bi(w.boneIndex1) + "," + F(w.weight1, 4) + "," + bi(w.boneIndex2) + "," + F(w.weight2, 4) + "," + bi(w.boneIndex3) + "," + F(w.weight3, 4)).ToArray()) + "]");
                var bones0 = smr.bones != null ? smr.bones : new Transform[0];
                sb.Append(",\"bind\":{" + string.Join(",", bones0.Select((b, i) => b ? Q(bones.IndexOf(b).ToString()) + ":[" + Aff(bind[Mathf.Min(i, bind.Length - 1)]) + "]" : null).Where(x => x != null).ToArray()) + "}}");
                return sb.ToString();
            }

            static string Aff(Matrix4x4 m) { return F(m.m00, 5) + "," + F(m.m10, 5) + "," + F(m.m01, 5) + "," + F(m.m11, 5) + "," + F(m.m03, 4) + "," + F(m.m13, 4); }

            bool bowLogged;
            void LogBow(Part part, Dictionary<Renderer, Sprite> before)
            {
                var sb = new StringBuilder("[CC2D-RIG] BOW DIAGNOSTIC (" + bt + ", part " + part.name + ", slot OffHand). Send this whole message to the developer.\n");
                sb.AppendLine("bowLink entries:");
                foreach (var kv in SetupData.bowLink)
                {
                    var t = root.Find(kv.Value); var r = t ? t.GetComponent<Renderer>() : null; var sr = r as SpriteRenderer; Rend rr = null; if (r) byR.TryGetValue(r, out rr);
                    sb.AppendLine("  " + kv.Key + " -> " + kv.Value + " | found=" + (t != null) + " renderer=" + (r ? r.GetType().Name : "none") + " sprite=" + (sr && sr.sprite ? sr.sprite.name : "null") + " enabled=" + (r && r.enabled) + " active=" + (t && t.gameObject.activeInHierarchy) + " inRig=" + (rr != null) + " slot=" + (rr != null ? rr.slot : "-"));
                }
                sb.AppendLine("arrowLink = " + SetupData.arrowLink);
                sb.AppendLine("SpriteRenderers whose sprite CHANGED when the bow was equipped:");
                int n = 0;
                foreach (var r in root.GetComponentsInChildren<SpriteRenderer>(true))
                {
                    Sprite was; before.TryGetValue(r, out was); if (was == r.sprite) continue; n++;
                    Rend rr; byR.TryGetValue(r, out rr);
                    sb.AppendLine("  " + PathOf(root, r.transform) + " : " + (was ? was.name : "null") + " -> " + (r.sprite ? r.sprite.name : "null") + " | inRig=" + (rr != null) + (rr != null ? " slot=" + rr.slot : ""));
                }
                if (n == 0) sb.AppendLine("  (none: equipping did not change any SpriteRenderer)");
                sb.AppendLine("Bow part: texture=" + (part.texture ? part.texture.name : "null") + " supported=" + (part.supportedBody == null ? "all" : string.Join(",", part.supportedBody.Select(x => x.ToString()).ToArray())));
                Debug.Log(sb.ToString());
            }

            // ---------------------------------------------------------- items
            ItemOut ExportItem(SlotInfo sl, Part part, string id, string name, string pkg)
            {
                var it = new ItemOut { id = id, name = name, pkg = pkg };
                var w = part as Weapon; if (w) it.wcat = w.weaponCategory.ToString();
                snap.RestorePose(); snap.RestoreVis();
                foreach (var q in Slots) v.EquipPart(q.cat, (Part)null);
                Dictionary<Renderer, Sprite> before = null;
                bool bowProbe = part is Weapon && ((Weapon)part).weaponCategory == WeaponCategory.Bow && !bowLogged;
                if (bowProbe) before = root.GetComponentsInChildren<SpriteRenderer>(true).ToDictionary(r => (Renderer)r, r => r.sprite);
                if (part) v.EquipPart(sl.cat, part);
                if (bowProbe) { bowLogged = true; LogBow(part, before); }
                // the skin must be present to read tattoo layout
                if (sl != null && sl.cat == SlotCategory.SkinDetails) { var sk = (PartList.Static.FindParts(SlotCategory.BodySkin) ?? new List<Part>()).FirstOrDefault(p => Supports(p, bt)); if (sk) v.EquipPart(SlotCategory.BodySkin, sk); }

                IEnumerable<Rend> mine;
                if (sl == null) mine = rends.Where(r => r.slot == "base");
                else if (sl.cat == SlotCategory.SkinDetails) mine = rends.Where(r => skinSet.Contains(r.r) && r.kind == "sprite");
                else mine = rends.Where(r => r.slot == sl.id);

                var cache = new Dictionary<Texture, Color32[]>(); var dims = new Dictionary<Texture, int[]>();
                Func<Texture, bool, Color32[]> read = (tex, lin) => { Color32[] px; if (cache.TryGetValue(tex, out px)) return px; int rw, rh; px = ReadTexture(tex, lin, out rw, out rh); cache[tex] = px; dims[tex] = new[] { rw, rh }; return px; };
                Texture2D mainTex = part ? part.texture : null, maskTex = part ? part.colorMask : null;
                bool tattoo = sl != null && sl.cat == SlotCategory.SkinDetails;
                it.colorable = tattoo ? (mainTex ? 1 : 0) : (maskTex ? 3 : 0);
                foreach (var rd in mine)
                {
                    try
                    {
                        if (rd.kind == "skinned")
                        {
                            if (!mainTex) continue;
                            int tw, th; var px = ReadTexture(mainTex, false, out tw, out th); Color32[] mp = null;
                            if (maskTex) { int mw, mh; mp = ReadTexture(maskTex, true, out mw, out mh); if (mw != tw || mh != th) { mp = CropScaled(mp, mw, mh, mw / (float)tw, mh / (float)th, 0, 0, tw, th); resampled++; } }
                            if (tw > 1024 || th > 1024) warnings.Add("Item " + (sl != null ? sl.id : "") + "/" + id + ": large cloth texture " + tw + "x" + th + ".");
                            it.crops.Add(new Crop2 { rid = rd.id, px = px, mpx = mp, w = tw, h = th, pvx = 0, pvy = 0, ppu = 1f });
                            continue;
                        }
                        var sr = rd.r as SpriteRenderer; if (!sr || !sr.sprite) continue;
                        var sp = sr.sprite; var tex = sp.texture; if (!tex) continue;
                        Rect tr = sp.textureRect;
                        int x = Mathf.RoundToInt(tr.x), y = Mathf.RoundToInt(tr.y), cw = Mathf.RoundToInt(tr.width), ch = Mathf.RoundToInt(tr.height);
                        if (cw <= 0 || ch <= 0) continue;
                        Crop2 c;
                        if (tattoo)
                        {
                            // tattoo texture shares the layout (UV) of the skin texture: take the same relative rect
                            if (!mainTex) continue;
                            int fw, fh; var full = read(mainTex, false); fw = dims[mainTex][0]; fh = dims[mainTex][1];
                            float sx = fw / (float)tex.width, sy = fh / (float)tex.height;
                            int dx = Mathf.RoundToInt(x * sx), dy = Mathf.RoundToInt(y * sy), dw = Mathf.Max(1, Mathf.RoundToInt(cw * sx)), dh = Mathf.Max(1, Mathf.RoundToInt(ch * sy));
                            c = new Crop2 { rid = rd.id, px = Crop(full, fw, fh, dx, dy, dw, dh), w = dw, h = dh, pvx = sp.pivot.x - sp.textureRectOffset.x, pvy = sp.pivot.y - sp.textureRectOffset.y, ppu = sp.pixelsPerUnit };
                        }
                        else
                        {
                            Texture src = tex;
                            // the sprite of a part belongs to part.texture; its colour mask has the same layout
                            int sw, sh; var full = read(src, false); sw = dims[src][0]; sh = dims[src][1];
                            c = new Crop2 { rid = rd.id, px = Crop(full, sw, sh, x, y, cw, ch), w = cw, h = ch, pvx = sp.pivot.x - sp.textureRectOffset.x, pvy = sp.pivot.y - sp.textureRectOffset.y, ppu = sp.pixelsPerUnit };
                            if (maskTex && rd.tint == null)
                            {
                                int mw, mh; Color32[] mfull;
                                if (!cache.TryGetValue(maskTex, out mfull)) { mfull = ReadTexture(maskTex, true, out mw, out mh); cache[maskTex] = mfull; dims[maskTex] = new[] { mw, mh }; }
                                mw = dims[maskTex][0]; mh = dims[maskTex][1];
                                float sx = mw / (float)sw, sy = mh / (float)sh;
                                c.mpx = CropScaled(mfull, mw, mh, sx, sy, x, y, cw, ch);       // mask may have another resolution than the texture: resampled to the sprite size
                                if (Mathf.Abs(sx - 1f) > 0.01f || Mathf.Abs(sy - 1f) > 0.01f) resampled++;
                            }
                        }
                        it.crops.Add(c);
                    }
                    catch (Exception e) { warnings.Add("Item " + id + " renderer " + rd.path + ": " + e.GetType().Name + " " + e.Message); }
                }
                if (it.crops.Count == 0) return it;
                Color32[] atlas, mask; int aw, ah; Pack(it.crops, out atlas, out mask, out aw, out ah);
                string slotDir = sl == null ? "base" : sl.id;
                string rel = "items/" + slotDir + "/" + id + ".png"; WritePng(Path.Combine(dir, rel.Replace('/', Path.DirectorySeparatorChar)), atlas, aw, ah);
                it.atlas = rel; it.aw = aw; it.ah = ah;
                if (mask != null && it.crops.Any(c => c.mpx != null)) { string mrel = "items/" + slotDir + "/" + id + "_m.png"; WritePng(Path.Combine(dir, mrel.Replace('/', Path.DirectorySeparatorChar)), mask, aw, ah); it.mask = mrel; }
                else it.colorable = tattoo ? it.colorable : (it.mask == null ? 0 : it.colorable);
                return it;
            }

            string ItemJson(ItemOut it)
            {
                if (it.crops.Count == 0) return "{\"id\":" + Q(it.id) + ",\"name\":" + Q(it.name) + ",\"parts\":{}}";
                var sb = new StringBuilder();
                sb.Append("{\"id\":" + Q(it.id) + ",\"name\":" + Q(it.name) + ",\"package\":" + Q(it.pkg) + ",\"weaponCategory\":" + Q(it.wcat) + ",\"colorable\":" + it.colorable);
                sb.Append(",\"defaultColors\":[" + string.Join(",", Enumerable.Range(0, Math.Max(it.colorable, 0)).Select(i => Q("#ffffff")).ToArray()) + "]");
                sb.Append(",\"atlas\":" + Q(it.atlas) + ",\"mask\":" + (it.mask == null ? "null" : Q(it.mask)) + ",\"size\":[" + it.aw + "," + it.ah + "]");
                sb.Append(",\"parts\":{" + string.Join(",", it.crops.Select(c => Q(c.rid.ToString()) + ":[" + c.x + "," + c.y + "," + c.w + "," + c.h + "," + F(c.pvx, 2) + "," + F(c.pvy, 2) + "," + F(c.ppu, 3) + "]").ToArray()) + "}}");
                return sb.ToString();
            }

            // ---------------------------------------------------------- clips / tracks
            sealed class Track { public string name; public int n; public float length; public bool loop; public List<float> ln = new List<float>(); public Dictionary<string, List<float>> fx = new Dictionary<string, List<float>>(); public List<float> m = new List<float>(), bm = new List<float>(); public Dictionary<string, List<string>> vis = new Dictionary<string, List<string>>(); public List<int> ids; }

            string fxJson = "null";
            List<string> ExportClips()
            {
                // weapon FX (slash arcs): sprite swaps on SpriteRenderers under the FX links; recorded per frame as [a,b,c,d,tx,ty,spriteIndex(-1 = off)]
                var fxR = new List<SpriteRenderer>(); var fxSp = new List<Sprite>(); var fxIdx = new Dictionary<Sprite, int>();
                foreach (var fp in SetupData.weaponFXLinks.Values) { var ft = root.Find(fp); var fr = ft ? ft.GetComponent<SpriteRenderer>() : null; if (fr && !fxR.Contains(fr)) fxR.Add(fr); }
                var an = v.GetComponent<Animator>();
                var all = an && an.runtimeAnimatorController ? an.runtimeAnimatorController.animationClips.Where(c => c).Distinct().ToList() : new List<AnimationClip>();
                Regex ex = allStuff || string.IsNullOrEmpty(s.excludeClips) ? null : new Regex(s.excludeClips, RegexOptions.IgnoreCase);
                Regex inc = allStuff || string.IsNullOrEmpty(s.includeOnly) ? null : new Regex(s.includeOnly, RegexOptions.IgnoreCase);
                var clips = all.Where(c => (ex == null || !ex.IsMatch(c.name)) && (inc == null || inc.IsMatch(c.name))).ToList();
                var tracks = new List<Track>();
                foreach (var c in clips) { int n = c.length <= 0.0001f ? 1 : Mathf.Max(2, Mathf.RoundToInt(c.length * s.fps)); tracks.Add(new Track { name = c.name, n = n, length = c.length, loop = c.isLooping }); }

                var weapons = (PartList.Static.FindParts(SlotCategory.MainHand) ?? new List<Part>()).OfType<Weapon>().Where(p => p && Supports(p, bt)).ToList();
                var offs = (PartList.Static.FindParts(SlotCategory.OffHand) ?? new List<Part>()).OfType<Weapon>().Where(p => p && Supports(p, bt)).ToList();
                Func<List<Weapon>, WeaponCategory, Part> first = (l, wc) => l.FirstOrDefault(x => x.weaponCategory == wc);
                var setups = new Dictionary<string, Part[]>
                {
                    { "none", new Part[] { null, null } }, { "one", new[] { first(weapons, WeaponCategory.OneHanded), null } }, { "two", new[] { first(weapons, WeaponCategory.TwoHanded), null } },
                    { "oneshield", new[] { first(weapons, WeaponCategory.OneHanded), first(offs, WeaponCategory.Shield) } }, { "dual", new[] { first(weapons, WeaponCategory.OneHanded), first(offs, WeaponCategory.OneHanded) } },
                };
                foreach (var lo2 in Loadouts)                                      // bow / rifle / ...: main hand if CC2D offers such a weapon there, else the off hand
                {
                    if (setups.ContainsKey(lo2)) continue; WeaponCategory wc; if (!Enum.TryParse(lo2, true, out wc)) continue;
                    var m1 = first(weapons, wc); var o1 = first(offs, wc);
                    setups[lo2] = m1 ? new Part[] { m1, null } : new Part[] { null, o1 };
                }
                bool firstPass = true; int pi = 0;
                foreach (var lo in Loadouts)
                {
                    Progress("tracks: " + lo, 0.9f + 0.1f * pi++ / Loadouts.Length);
                    snap.RestorePose(); snap.RestoreVis();
                    foreach (var q in Slots) v.EquipPart(q.cat, (Part)null);
                    foreach (var q in Slots)
                    {
                        if (q.cat == SlotCategory.MainHand || q.cat == SlotCategory.OffHand || q.cat == SlotCategory.SkinDetails) continue;
                        var any = (PartList.Static.FindParts(q.cat) ?? new List<Part>()).FirstOrDefault(p => Supports(p, bt)); if (any) v.EquipPart(q.cat, any);
                    }
                    var su = setups[lo]; if (su[0]) v.EquipPart(SlotCategory.MainHand, su[0]); if (su[1]) v.EquipPart(SlotCategory.OffHand, su[1]);
                    snap.Vis();
                    for (int ci = 0; ci < clips.Count; ci++)
                    {
                        var clip = clips[ci]; var tr = tracks[ci]; var vlist = new List<string>(); tr.vis[lo] = vlist;
                        for (int f = 0; f < tr.n; f++)
                        {
                            snap.RestorePose(); snap.RestoreVis(); root.localRotation = Quaternion.identity;
                            clip.SampleAnimation(root.gameObject, tr.n <= 1 ? 0f : clip.length * f / (float)tr.n);
                            var sbv = new StringBuilder(rends.Count);
                            foreach (var rd in rends) sbv.Append(rd.r && rd.r.enabled && rd.r.gameObject.activeInHierarchy ? '1' : '0');
                            vlist.Add(sbv.ToString());
                            var w2l = root.worldToLocalMatrix;
                            if (fxR.Count > 0)
                            {
                                List<float> fl; if (!tr.fx.TryGetValue(lo, out fl)) tr.fx[lo] = fl = new List<float>();
                                foreach (var fr in fxR)
                                {
                                    bool on = fr && fr.enabled && fr.gameObject.activeInHierarchy && fr.sprite != null; int si = -1;
                                    if (on) { if (!fxIdx.TryGetValue(fr.sprite, out si)) { si = fxSp.Count; fxIdx[fr.sprite] = si; fxSp.Add(fr.sprite); } }
                                    var fm = w2l * fr.transform.localToWorldMatrix; AddM(fl, fm); fl.Add(si);
                                }
                            }
                            if (firstPass)
                            {
                                foreach (var rd in rends) AddM(tr.m, w2l * rd.r.transform.localToWorldMatrix);
                                foreach (var b in bones) AddM(tr.bm, w2l * b.localToWorldMatrix);
                                var fk = new float[nodes.Count][];
                                for (int ni = 0; ni < nodes.Count; ni++)
                                {
                                    var nt = nodes[ni]; var la = LocalAff(nt); foreach (var x in la) tr.ln.Add(x);
                                    int pi2; fk[ni] = nt.parent && nodeIdx.TryGetValue(nt.parent, out pi2) ? Mul2(fk[pi2], la) : la;
                                    var wm = w2l * nt.localToWorldMatrix; var wa = new[] { wm.m00, wm.m10, wm.m01, wm.m11, wm.m03, wm.m13 };
                                    for (int q = 0; q < 6; q++) fkError = Mathf.Max(fkError, Mathf.Abs(wa[q] - fk[ni][q]));
                                }
                            }
                        }
                    }
                    firstPass = false;
                }
                if (fxSp.Count > 0)
                {
                    try
                    {
                        var fit = new ItemOut { id = "fx", name = "FX", pkg = "FX" };
                        for (int i = 0; i < fxSp.Count; i++)
                        {
                            var sp = fxSp[i]; Rect tr0 = sp.textureRect; int fw, fh; var full = ReadTexture(sp.texture, false, out fw, out fh);
                            int x = Mathf.RoundToInt(tr0.x), y = Mathf.RoundToInt(tr0.y), cw = Mathf.RoundToInt(tr0.width), ch = Mathf.RoundToInt(tr0.height); if (cw <= 0 || ch <= 0) continue;
                            fit.crops.Add(new Crop2 { rid = i, px = Crop(full, fw, fh, x, y, cw, ch), w = cw, h = ch, pvx = sp.pivot.x - sp.textureRectOffset.x, pvy = sp.pivot.y - sp.textureRectOffset.y, ppu = sp.pixelsPerUnit });
                        }
                        Color32[] fa, fm2; int faw, fah; Pack(fit.crops, out fa, out fm2, out faw, out fah);
                        string frel = "fx/fx.png"; WritePng(Path.Combine(dir, "fx", "fx.png"), fa, faw, fah);
                        fit.atlas = frel; fit.aw = faw; fit.ah = fah;
                        fxJson = "{\"count\":" + fxR.Count + ",\"item\":" + ItemJson(fit) + "}";
                    }
                    catch (Exception e) { warnings.Add("FX: " + e.GetType().Name + " " + e.Message); }
                }
                var res = new List<string>();
                Directory.CreateDirectory(Path.Combine(dir, "tracks"));
                for (int ci = 0; ci < tracks.Count; ci++)
                {
                    var tr = tracks[ci]; string file = "tracks/" + Sanitize(tr.name) + ".json";
                    var sb = new StringBuilder();
                    sb.Append("{\"name\":" + Q(tr.name) + ",\"frames\":" + tr.n + ",\"length\":" + F(tr.length, 4) + ",\"loop\":" + (tr.loop ? "true" : "false") + ",\"fps\":" + s.fps);
                    sb.Append(",\"m\":[" + string.Join(",", tr.m.Select(x => F(x, 4)).ToArray()) + "]");
                    sb.Append(",\"bm\":[" + string.Join(",", tr.bm.Select(x => F(x, 4)).ToArray()) + "]");
                    sb.Append(",\"ln\":[" + string.Join(",", tr.ln.Select(x => F(x, 4)).ToArray()) + "]");
                    var fxAny = tr.fx.Where(kv => { for (int q = 6; q < kv.Value.Count; q += 7) if (kv.Value[q] >= 0) return true; return false; }).ToList();
                    if (fxAny.Count > 0) sb.Append(",\"fx\":{" + string.Join(",", fxAny.Select(kv => Q(kv.Key) + ":[" + string.Join(",", kv.Value.Select(x => F(x, 4)).ToArray()) + "]").ToArray()) + "}");
                    sb.Append(",\"vis\":{" + string.Join(",", tr.vis.Select(kv => Q(kv.Key) + ":[" + string.Join(",", kv.Value.Select(Q).ToArray()) + "]").ToArray()) + "}}");
                    File.WriteAllText(Path.Combine(dir, file.Replace('/', Path.DirectorySeparatorChar)), sb.ToString(), new UTF8Encoding(false));
                    res.Add("{\"name\":" + Q(tr.name) + ",\"frames\":" + tr.n + ",\"fps\":" + s.fps + ",\"length\":" + F(tr.length, 4) + ",\"loop\":" + (tr.loop ? "true" : "false") + ",\"file\":" + Q(file) + "}");
                }
                if (fkError > 0.003f) warnings.Add("Skeleton check: composing the local 2D matrices differs from the real world matrices by up to " + F(fkError, 4) + " units (3D rotations in the hierarchy?): body sliders may look wrong.");
                if (clips.Count == 0) warnings.Add("No animation clips were exported (the Animator has none, or the filters removed them all).");
                return res;
            }

            static void AddM(List<float> l, Matrix4x4 m) { l.Add(m.m00); l.Add(m.m10); l.Add(m.m01); l.Add(m.m11); l.Add(m.m03); l.Add(m.m13); }
        }
    }
}
