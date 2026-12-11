import { CameraView, useCameraPermissions } from 'expo-camera';
import { File } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, Text, View } from 'react-native';
import { Btn, C, Header } from '../../App';
import { CardFields, CardLine, parseCardQr, parseCardText } from '../card';

type Recognize = (uri: string) => Promise<{ text: string; blocks: { lines: { text: string; frame: { top: number; bottom: number } }[] }[] }>;

/** The text reader is a native module. In a build without it (Expo Go) the
 *  import throws; the rest of the app keeps working and this says why. */
function textReader(): Recognize | null {
  try { return require('@infinitered/react-native-mlkit-text-recognition').recognizeText as Recognize; }
  catch { return null; }
}

const remove = (uri?: string) => { try { if (uri) { const f = new File(uri); if (f.exists) f.delete(); } } catch { /* gone */ } };

/** Back camera on a visiting card. A QR code on the card is read the moment
 *  it's in view; otherwise "Read card" photographs it and reads the printed
 *  text on the phone. The photo is deleted straight after: only the text
 *  goes into the lead form, for the salesperson to check. */
export default function CardScan({ onDone, onCancel }: { onDone: (f: CardFields, text: string) => void; onCancel: () => void }) {
  const [perm, requestPerm] = useCameraPermissions();
  const cam = useRef<CameraView>(null);
  const [busy, setBusy] = useState(false);
  const done = useRef(false);

  function finish(f: CardFields, text: string) {
    if (done.current) return;
    done.current = true;
    onDone(f, text);
  }

  function onQr({ data }: { data: string }) {
    const f = parseCardQr(data);
    if (f && (f.name || f.phones.length)) finish(f, data);
  }

  async function read() {
    const recognize = textReader();
    if (!recognize) {
      Alert.alert('Card reading is not in this build', 'It needs the installed HXG Connect app (not Expo Go). You can still type the details.');
      return;
    }
    setBusy(true);
    let photo: string | undefined, small: string | undefined;
    try {
      photo = (await cam.current?.takePictureAsync({ quality: 0.9 }))?.uri;
      if (!photo) throw new Error('The camera did not take a photo. Try again.');
      // Big enough for small print, small enough not to run a cheap phone out of memory.
      small = (await (await ImageManipulator.manipulate(photo, { maxWidth: 2000, maxHeight: 2000 }).renderAsync()).saveAsync({ format: SaveFormat.JPEG, compress: 0.9 })).uri;
      const r = await recognize(small);
      const lines: CardLine[] = r.blocks.flatMap(b => b.lines.map(l => ({ text: l.text, height: Math.abs(l.frame.bottom - l.frame.top) })));
      if (!r.text.trim() || !lines.length) {
        Alert.alert('No text found', 'Hold the card flat, fill the frame with it, and make sure it is well lit.');
        return;
      }
      finish(parseCardText(lines), r.text);
    } catch (e: any) {
      Alert.alert('Could not read the card', e?.message ?? 'Try again, or type the details.');
    } finally {
      remove(photo); remove(small);
      setBusy(false);
    }
  }

  if (!perm) return <View style={{ flex: 1 }} />;
  if (!perm.granted) return (
    <View style={{ flex: 1 }}><Header title="Scan visiting card" right={<Btn small title="Cancel" onPress={onCancel} />} />
      <View style={{ padding: 16 }}><Text style={{ marginBottom: 12, color: C.ink2 }}>Scanning a card needs the camera.</Text>
        <Btn title={perm.canAskAgain ? 'Allow camera' : 'Open settings'} kind="primary" onPress={() => (perm.canAskAgain ? requestPerm() : Linking.openSettings())} /></View></View>
  );
  return (
    <View style={{ flex: 1 }}>
      <Header title="Scan visiting card" sub="Fill the frame with the card. A QR code on it is read straight away." right={<Btn small title="Cancel" onPress={onCancel} />} />
      <View style={{ flex: 1, marginHorizontal: 16, borderRadius: 8, overflow: 'hidden', backgroundColor: '#000' }}>
        <CameraView ref={cam} style={{ flex: 1 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={busy ? undefined : onQr} />
        {/* card-shaped guide: visiting cards are about 1.75 : 1 */}
        <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
          <View style={{ width: '88%', aspectRatio: 1.75, borderWidth: 2, borderColor: '#fff', borderRadius: 10 }} />
        </View>
        {busy && <View style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,.45)' }}>
          <ActivityIndicator color="#fff" /><Text style={{ color: '#fff', marginTop: 8 }}>Reading the card…</Text></View>}
      </View>
      <View style={{ padding: 16 }}><Btn title={busy ? 'Reading…' : 'Read card'} kind="primary" disabled={busy} onPress={read} /></View>
    </View>
  );
}
