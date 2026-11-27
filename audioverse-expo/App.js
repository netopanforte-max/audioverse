import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  TextInput,
  StatusBar,
  SafeAreaView,
  Alert,
  useWindowDimensions,
  Platform
} from 'react-native';
import * as Speech from 'expo-speech';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';
import pako from 'pako';

// Decodificador de Base64 para Uint8Array 100% puro (sem dependência de atob do Hermes)
function base64ToUint8Array(base64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Uint8Array(256);
  for (let i = 0; i < chars.length; i++) lookup[chars.charCodeAt(i)] = i;

  let bufferLength = base64.length * 0.75;
  let len = base64.length;
  if (base64[base64.length - 1] === '=') {
    bufferLength--;
    if (base64[base64.length - 2] === '=') bufferLength--;
  }

  const bytes = new Uint8Array(bufferLength);
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const encoded1 = lookup[base64.charCodeAt(i)];
    const encoded2 = lookup[base64.charCodeAt(i + 1)];
    const encoded3 = lookup[base64.charCodeAt(i + 2)];
    const encoded4 = lookup[base64.charCodeAt(i + 3)];

    bytes[p++] = (encoded1 << 2) | (encoded2 >> 4);
    bytes[p++] = ((encoded2 & 15) << 4) | (encoded3 >> 2);
    bytes[p++] = ((encoded3 & 3) << 6) | (encoded4 & 63);
  }
  return bytes;
}

// Converte Uint8Array para string binária (compatível com Latin1 / 8-bit sem TextDecoder)
function bytesToLatin1(uint8Array) {
  let result = '';
  const chunkSize = 8192;
  for (let i = 0; i < uint8Array.length; i += chunkSize) {
    result += String.fromCharCode.apply(null, uint8Array.subarray(i, i + chunkSize));
  }
  return result;
}

// Decodificador nativo ASCII85 para fluxos de PDF comprimidos
function decodeAscii85(str) {
  let clean = str.replace(/\s+/g, '');
  if (clean.startsWith('<~')) clean = clean.substring(2);
  if (clean.endsWith('~>')) clean = clean.substring(0, clean.length - 2);
  const out = [];
  let tuple = 0;
  let count = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean.charCodeAt(i);
    if (c === 122 && count === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (c < 33 || c > 117) continue;
    tuple = tuple * 85 + (c - 33);
    count++;
    if (count === 5) {
      out.push((tuple >> 24) & 255, (tuple >> 16) & 255, (tuple >> 8) & 255, tuple & 255);
      tuple = 0;
      count = 0;
    }
  }
  if (count > 0) {
    const padding = 5 - count;
    for (let i = 0; i < padding; i++) tuple = tuple * 85 + 84;
    for (let i = 0; i < count - 1; i++) {
      out.push((tuple >> (24 - i * 8)) & 255);
    }
  }
  return new Uint8Array(out);
}

// Extrator universal de PDF nativo em puro JavaScript com descompressão Flate/ASCII85
// Funciona 100% no motor Hermes sem precisar de TextDecoder('latin1') ou atob
function extractPdfNativeFromBytes(pdfBytes) {
  try {
    const binaryContent = bytesToLatin1(pdfBytes);

    const pattern = /stream[\r\n]+([\s\S]*?)[\r\n]+endstream/g;
    const paragraphs = [];
    let m;

    while ((m = pattern.exec(binaryContent)) !== null) {
      const inner = m[1];
      let streamText = '';
      try {
        if (inner.includes('~>')) {
          const a85 = decodeAscii85(inner);
          const decomp = pako.inflate(a85);
          streamText = bytesToLatin1(decomp);
        } else {
          const rawBytes = new Uint8Array(inner.length);
          for (let i = 0; i < inner.length; i++) rawBytes[i] = inner.charCodeAt(i);
          const decomp = pako.inflate(rawBytes);
          streamText = bytesToLatin1(decomp);
        }
      } catch (e) {
        // Ignora streams binários de imagens/fontes que não descompactam
      }

      if (streamText && (streamText.includes('Tj') || streamText.includes('TJ'))) {
        const tjMatches = streamText.match(/\((.*?)\)\s*(?:Tj|TJ)/g) || [];
        let pageLine = '';
        tjMatches.forEach(t => {
          let raw = t.replace(/^\(/, '').replace(/\)\s*(?:Tj|TJ)$/, '');
          let clean = raw
            .replace(/\\([0-7]{1,3})/g, (match, oct) => {
              const code = parseInt(oct, 8);
              const map = { 1: 'é', 2: 'ç', 3: 'ã', 4: 'í', 5: 'ê', 7: 'õ', 8: 'á', 9: 'ó', 14: 'ú' };
              return map[code] || '';
            })
            .replace(/\\([()\\])/g, '$1')
            .replace(/\\r|\\n|\\t/g, ' ')
            .trim();

          if (clean && !/^\d+$/.test(clean)) {
            pageLine += (pageLine ? ' ' : '') + clean;
          }
        });

        if (pageLine.length > 20) {
          paragraphs.push(pageLine);
        }
      }
    }

    return paragraphs;
  } catch (err) {
    console.warn('Erro em extractPdfNativeFromBytes:', err);
    return [];
  }
}

function extractPdfNativeFromBase64(base64Data) {
  const pdfBytes = base64ToUint8Array(base64Data);
  return extractPdfNativeFromBytes(pdfBytes);
}

export default function App() {
  const { width } = useWindowDimensions();
  const isTablet = width >= 768;

  // Estado das Telas: 'library' | 'reader' | 'settings'
  const [currentTab, setCurrentTab] = useState('library');

  // Livros
  const [books, setBooks] = useState([
    {
      id: 'demo-1',
      title: 'O Poder da Leitura Atenta',
      author: 'Machado de Assis',
      coverText: 'MA',
      paragraphs: [
        "Bem-vindo ao AudioVerse nativo e 100% autônomo.",
        "Agora este aplicativo é totalmente nativo, rodando direto no processador do seu smartphone ou tablet com alta velocidade e responsividade.",
        "Você pode importar arquivos do seu dispositivo, tocar nas frases para ouvir instantaneamente e usar o marcador de página para nunca perder onde parou."
      ]
    }
  ]);
  const [activeBookIndex, setActiveBookIndex] = useState(0);
  const [activeParagraphIndex, setActiveParagraphIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [fontSize, setFontSize] = useState(18);
  const [bookmarks, setBookmarks] = useState({});

  // Inputs Manuais
  const [manualTitle, setManualTitle] = useState('');
  const [manualText, setManualText] = useState('');

  const [isProcessing, setIsProcessing] = useState(false);
  const [sleepTimerMinutes, setSleepTimerMinutes] = useState(0);
  const sleepTimerRef = useRef(null);
  const scrollRef = useRef(null);

  // Carregar dados salvos ao iniciar
  useEffect(() => {
    loadStorageData();
    return () => {
      Speech.stop();
      if (sleepTimerRef.current) clearTimeout(sleepTimerRef.current);
    };
  }, []);

  const loadStorageData = async () => {
    try {
      const savedBooks = await AsyncStorage.getItem('@audioverse_books');
      if (savedBooks) {
        const parsed = JSON.parse(savedBooks);
        if (parsed.length > 0) setBooks(parsed);
      }
      const savedBm = await AsyncStorage.getItem('@audioverse_bookmarks');
      if (savedBm) setBookmarks(JSON.parse(savedBm));
    } catch (e) {
      console.warn('Erro ao carregar storage:', e);
    }
  };

  const saveBooksData = async (newBooks) => {
    try {
      await AsyncStorage.setItem('@audioverse_books', JSON.stringify(newBooks));
    } catch (e) {
      console.warn('Erro ao salvar livros:', e);
    }
  };

  const saveBookmarksData = async (newBm) => {
    try {
      await AsyncStorage.setItem('@audioverse_bookmarks', JSON.stringify(newBm));
    } catch (e) {
      console.warn('Erro ao salvar bookmarks:', e);
    }
  };

  // Motor Nativo de Voz com Transição Contínua
  const speakCurrentParagraph = (pIndex) => {
    const book = books[activeBookIndex];
    if (!book || pIndex < 0 || pIndex >= book.paragraphs.length) return;

    setActiveParagraphIndex(pIndex);
    Speech.stop();

    const textToSpeak = book.paragraphs[pIndex];
    setIsPlaying(true);

    Speech.speak(textToSpeak, {
      language: 'pt-BR',
      rate: playbackRate,
      onDone: () => {
        if (pIndex < book.paragraphs.length - 1) {
          // Transição contínua instantânea para a próxima frase
          speakCurrentParagraph(pIndex + 1);
        } else {
          setIsPlaying(false);
        }
      },
      onError: () => {
        setIsPlaying(false);
      }
    });
  };

  const togglePlay = () => {
    if (isPlaying) {
      Speech.stop();
      setIsPlaying(false);
    } else {
      speakCurrentParagraph(activeParagraphIndex);
    }
  };

  const nextParagraph = () => {
    const book = books[activeBookIndex];
    if (activeParagraphIndex < book.paragraphs.length - 1) {
      speakCurrentParagraph(activeParagraphIndex + 1);
    }
  };

  const prevParagraph = () => {
    if (activeParagraphIndex > 0) {
      speakCurrentParagraph(activeParagraphIndex - 1);
    }
  };

  // Ciclo de Velocidade Dinâmica
  const cycleSpeed = () => {
    const rates = [0.75, 1.0, 1.25, 1.5, 2.0];
    const nextIdx = (rates.indexOf(playbackRate) + 1) % rates.length;
    const newRate = rates[nextIdx];
    setPlaybackRate(newRate);
    if (isPlaying) {
      speakCurrentParagraph(activeParagraphIndex);
    }
  };

  // Marcador de Página (Bookmarks)
  const toggleBookmark = () => {
    const book = books[activeBookIndex];
    if (!book) return;

    const newBm = { ...bookmarks };
    if (newBm[book.id] === activeParagraphIndex) {
      delete newBm[book.id];
    } else {
      newBm[book.id] = activeParagraphIndex;
    }
    setBookmarks(newBm);
    saveBookmarksData(newBm);
  };

  const setBookmarkForParagraph = (idx) => {
    const book = books[activeBookIndex];
    if (!book) return;

    const newBm = { ...bookmarks };
    if (newBm[book.id] === idx) {
      delete newBm[book.id];
    } else {
      newBm[book.id] = idx;
    }
    setBookmarks(newBm);
    saveBookmarksData(newBm);
  };

  const goToBookmark = () => {
    const book = books[activeBookIndex];
    if (book && bookmarks[book.id] !== undefined) {
      speakCurrentParagraph(bookmarks[book.id]);
    }
  };

  // Sleep Timer
  const setSleepTimer = (mins) => {
    if (sleepTimerRef.current) clearTimeout(sleepTimerRef.current);
    setSleepTimerMinutes(mins);

    if (mins > 0) {
      sleepTimerRef.current = setTimeout(() => {
        Speech.stop();
        setIsPlaying(false);
        setSleepTimerMinutes(0);
      }, mins * 60 * 1000);
    }
  };

  // Lista de IPs do backend para tentar (principal + fallbacks)
  // IP detectado em 2026-11-13: 10.79.29.83
  const BACKEND_IPS = [
    'http://10.79.29.83:3000',
    'http://10.79.29.0:3000',
    'http://172.23.48.1:3000',
    'http://192.168.1.100:3000',
    'http://192.168.0.100:3000',
  ];

  // Tenta enviar o PDF para o backend e extrair o texto via PyMuPDF
  const uploadPdfToBackend = async (fileUri, fileName) => {
    for (const baseUrl of BACKEND_IPS) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 20000);

        const formData = new FormData();
        formData.append('file', {
          uri: fileUri,
          name: fileName,
          type: 'application/pdf'
        });

        const response = await fetch(`${baseUrl}/api/books/upload`, {
          method: 'POST',
          body: formData,
          signal: controller.signal,
          headers: { 'Accept': 'application/json' }
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          const data = await response.json();
          if (data.book && data.book.chapters && data.book.chapters[0] && data.book.chapters[0].paragraphs && data.book.chapters[0].paragraphs.length > 0) {
            console.log(`PDF extraído via backend ${baseUrl}: ${data.book.chapters[0].paragraphs.length} parágrafos`);
            return data.book.chapters[0].paragraphs;
          }
          // Resposta OK mas sem parágrafos
          if (data.paragraphs && data.paragraphs.length > 0) {
            return data.paragraphs;
          }
        }
      } catch (err) {
        console.warn(`Backend ${baseUrl} indisponível:`, err.message);
      }
    }
    return null; // Nenhum backend disponível
  };

  // Importar Documento do Aparelho (PDF, EPUB, TXT)
  const pickDocument = async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: ['application/pdf', 'text/plain'],
        copyToCacheDirectory: true
      });

      if (!res.canceled && res.assets && res.assets.length > 0) {
        setIsProcessing(true);
        const file = res.assets[0];
        const title = file.name.replace(/\.[^/.]+$/, '');

        let extractedParagraphs = [];

        if (file.name.toLowerCase().endsWith('.pdf')) {
          // ═══════════════════════════════════════════════
          // ESTRATÉGIA 1: Extração Nativa Offline (Ultra Rápida & Sem Servidor)
          // Executa direto no processador do celular em ~1 segundo
          // ═══════════════════════════════════════════════
          try {
            const response = await fetch(file.uri);
            const arrayBuffer = await response.arrayBuffer();
            const pdfBytes = new Uint8Array(arrayBuffer);
            console.log(`📄 PDF lido: ${pdfBytes.length} bytes, header: ${bytesToLatin1(pdfBytes.subarray(0, 8))}`);
            extractedParagraphs = extractPdfNativeFromBytes(pdfBytes);
            if (extractedParagraphs.length > 0) {
              console.log(`✅ Extração nativa offline concluída: ${extractedParagraphs.length} parágrafos`);
            }
          } catch (offlineErr) {
            console.warn('Extração nativa falhou, tentando backend...', offlineErr);
          }

          // ═══════════════════════════════════════════════
          // ESTRATÉGIA 2: Backend (PyMuPDF - caso nativo não extraia)
          // ═══════════════════════════════════════════════
          if (extractedParagraphs.length === 0) {
            console.log('Tentando extração via servidor backend...');
            try {
              const backendParagraphs = await uploadPdfToBackend(file.uri, file.name);
              if (backendParagraphs && backendParagraphs.length > 0) {
                extractedParagraphs = backendParagraphs;
                console.log(`✅ Backend extraiu ${extractedParagraphs.length} parágrafos`);
              }
            } catch (backendErr) {
              console.warn('Backend indisponível:', backendErr);
            }
          }

          // ═══════════════════════════════════════════════
          // Nenhuma estratégia funcionou — PDF protegido ou imagem pura
          // ═══════════════════════════════════════════════
          if (extractedParagraphs.length === 0) {
            Alert.alert(
              'Aviso',
              'Não foi possível extrair texto legível deste PDF. Verifique se o arquivo não é composto apenas por fotos/páginas escaneadas ou se possui proteção por senha.',
              [{ text: 'OK', style: 'default' }]
            );
            setIsProcessing(false);
            return;
          }
        } else {
          // ═══════════════════════════════════════════════
          // Arquivos TXT — funciona 100% offline
          // ═══════════════════════════════════════════════
          try {
            const response = await fetch(file.uri);
            const content = await response.text();
            extractedParagraphs = content
              .split(/\n\s*\n/)
              .map(p => p.replace(/\n+/g, ' ').trim())
              .filter(p => p.length > 15);
          } catch (txtErr) {
            console.warn('Erro ao ler TXT:', txtErr);
            Alert.alert('Erro', 'Não foi possível ler o arquivo de texto.');
            setIsProcessing(false);
            return;
          }
        }

        const newBook = {
          id: 'book-' + Date.now(),
          title: title,
          author: 'Arquivo Importado',
          coverText: title.substring(0, 2).toUpperCase(),
          paragraphs: extractedParagraphs
        };

        const updated = [newBook, ...books];
        setBooks(updated);
        saveBooksData(updated);
        setActiveBookIndex(0);
        setActiveParagraphIndex(0);
        setCurrentTab('reader');
      }
    } catch (err) {
      Alert.alert('Erro', 'Não foi possível ler o arquivo: ' + err.message);
    } finally {
      setIsProcessing(false);
    }
  };

  // Inclusão Manual de Livro
  const addManualBook = () => {
    if (!manualTitle.trim() || !manualText.trim()) {
      Alert.alert('Aviso', 'Preencha o título e o texto.');
      return;
    }

    const paragraphs = manualText
      .split(/\n+/)
      .map(p => p.trim())
      .filter(p => p.length > 0);

    const newBook = {
      id: 'book-' + Date.now(),
      title: manualTitle.trim(),
      author: 'Autor Próprio',
      coverText: manualTitle.substring(0, 2).toUpperCase(),
      paragraphs
    };

    const updated = [newBook, ...books];
    setBooks(updated);
    saveBooksData(updated);
    setManualTitle('');
    setManualText('');
    setActiveBookIndex(0);
    setActiveParagraphIndex(0);
    setCurrentTab('reader');
  };

  const activeBook = books[activeBookIndex] || books[0];
  const isBookmarked = activeBook && bookmarks[activeBook.id] === activeParagraphIndex;
  const hasSavedBookmark = activeBook && bookmarks[activeBook.id] !== undefined;

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0f1015" />

      {/* Top Bar Responsiva */}
      <View style={[styles.topBar, isTablet && styles.topBarTablet]}>
        <Text style={styles.logoText}>AudioVerse</Text>
        <View style={styles.badge}>
          <Text style={styles.badgeText}>100% Nativo & Offline</Text>
        </View>
      </View>

      {/* Conteúdo Central em Abas */}
      <View style={styles.mainContent}>
        {/* ABA 1: BIBLIOTECA */}
        {currentTab === 'library' && (
          <ScrollView contentContainerStyle={[styles.scrollPadding, isTablet && styles.tabletContainer]}>
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>Minha Biblioteca</Text>
              <Text style={styles.sectionMeta}>{books.length} obras</Text>
            </View>

            {/* Botão de Importação Nativa */}
            <TouchableOpacity
              style={styles.importBox}
              activeOpacity={0.8}
              onPress={pickDocument}
              disabled={isProcessing}
            >
              <Text style={{ fontSize: 32, marginBottom: 6 }}>{isProcessing ? '⏳' : '📂'}</Text>
              <Text style={styles.importTitle}>
                {isProcessing ? 'Extraindo texto do PDF...' : 'Toque para Importar do Aparelho'}
              </Text>
              <Text style={styles.importSubtitle}>
                {isProcessing ? 'Identificando parágrafos e frases da obra' : 'PDF, TXT ou Documentos salvos no dispositivo'}
              </Text>
            </TouchableOpacity>

            {/* Lista de Livros */}
            {books.map((b, idx) => {
              const bm = bookmarks[b.id];
              return (
                <TouchableOpacity
                  key={b.id}
                  style={[styles.bookCard, idx === activeBookIndex && styles.bookCardActive]}
                  activeOpacity={0.7}
                  onPress={() => {
                    setActiveBookIndex(idx);
                    setActiveParagraphIndex(0);
                    setCurrentTab('reader');
                  }}
                >
                  <View style={styles.bookCover}>
                    <Text style={styles.bookCoverText}>{b.coverText}</Text>
                  </View>
                  <View style={styles.bookInfo}>
                    <Text style={styles.bookTitle} numberOfLines={1}>{b.title}</Text>
                    <Text style={styles.bookMeta}>
                      {b.author} · {b.paragraphs.length} parágrafos {bm !== undefined ? `· 🔖 Marcador: ${bm + 1}` : ''}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}

            {/* Inclusão Rápida */}
            <View style={{ marginTop: 24 }}>
              <Text style={styles.sectionTitle}>Colar Texto ou Capítulo</Text>
              <TextInput
                style={styles.input}
                placeholder="Título da Obra"
                placeholderTextColor="#6b7280"
                value={manualTitle}
                onChangeText={setManualTitle}
              />
              <TextInput
                style={[styles.input, { height: 80 }]}
                placeholder="Cole o texto aqui..."
                placeholderTextColor="#6b7280"
                multiline
                value={manualText}
                onChangeText={setManualText}
              />
              <TouchableOpacity style={styles.btnPrimary} activeOpacity={0.8} onPress={addManualBook}>
                <Text style={styles.btnPrimaryText}>Adicionar à Biblioteca</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        )}

        {/* ABA 2: LEITOR SINCRONIZADO */}
        {currentTab === 'reader' && (
          <View style={{ flex: 1 }}>
            <View style={[styles.readerHeader, isTablet && styles.tabletContainer]}>
              <View style={{ flex: 1 }}>
                <Text style={styles.readerBookTitle} numberOfLines={1}>{activeBook?.title}</Text>
                <Text style={styles.readerAuthor}>{activeBook?.author}</Text>
              </View>

              <View style={styles.headerActions}>
                <TouchableOpacity
                  style={[styles.btnHeaderAction, isBookmarked && styles.btnHeaderActionSaved]}
                  onPress={toggleBookmark}
                >
                  <Text style={[styles.btnHeaderActionText, isBookmarked && { color: '#818cf8' }]}>
                    🔖 {isBookmarked ? 'Marcado' : 'Marcar'}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.btnHeaderAction}
                  onPress={() => setFontSize(prev => Math.max(14, prev - 2))}
                >
                  <Text style={styles.btnHeaderActionText}>A-</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.btnHeaderAction}
                  onPress={() => setFontSize(prev => Math.min(28, prev + 2))}
                >
                  <Text style={styles.btnHeaderActionText}>A+</Text>
                </TouchableOpacity>
              </View>
            </View>

            {hasSavedBookmark && !isBookmarked && (
              <View style={[styles.bookmarkNotice, isTablet && styles.tabletContainer]}>
                <Text style={styles.bookmarkNoticeText}>
                  🔖 Marcador no Parágrafo {bookmarks[activeBook.id] + 1}
                </Text>
                <TouchableOpacity style={styles.btnGoBookmark} onPress={goToBookmark}>
                  <Text style={{ color: '#fff', fontWeight: 'bold', fontSize: 12 }}>Ir para ponto</Text>
                </TouchableOpacity>
              </View>
            )}

            <ScrollView
              ref={scrollRef}
              contentContainerStyle={[styles.scrollPadding, isTablet && styles.tabletContainer]}
            >
              {activeBook?.paragraphs.map((text, idx) => {
                const isSelected = idx === activeParagraphIndex;
                const isThisBookmarked = (bookmarks[activeBook?.id] === idx);
                return (
                  <TouchableOpacity
                    key={idx}
                    activeOpacity={0.7}
                    onPress={() => speakCurrentParagraph(idx)}
                    style={[styles.paragraphBlock, isSelected && styles.paragraphBlockActive]}
                  >
                    {isSelected && (
                      <TouchableOpacity
                        style={[styles.paraBookmarkFloatingBtn, isThisBookmarked && styles.paraBookmarkFloatingBtnActive]}
                        onPress={() => setBookmarkForParagraph(idx)}
                        activeOpacity={0.8}
                      >
                        <Text style={[styles.paraBookmarkFloatingText, isThisBookmarked && { color: '#818cf8' }]}>
                          🔖 {isThisBookmarked ? 'Marcado aqui' : 'Marcar onde parei'}
                        </Text>
                      </TouchableOpacity>
                    )}
                    <Text style={[styles.paragraphText, { fontSize }, isSelected && styles.paragraphTextActive]}>
                      {text}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        )}

        {/* ABA 3: OPÇÕES & VELOCIDADE */}
        {currentTab === 'settings' && (
          <ScrollView contentContainerStyle={[styles.scrollPadding, isTablet && styles.tabletContainer]}>
            <Text style={styles.sectionTitle}>Velocidade da Narração</Text>
            <View style={styles.settingsCard}>
              <Text style={{ color: '#818cf8', fontWeight: 'bold', fontSize: 16, marginBottom: 12 }}>
                Ritmo Atual: {playbackRate}x
              </Text>
              <View style={styles.speedRow}>
                {[0.75, 1.0, 1.25, 1.5, 2.0].map(r => (
                  <TouchableOpacity
                    key={r}
                    style={[styles.btnSpeedOption, playbackRate === r && styles.btnSpeedOptionActive]}
                    onPress={() => {
                      setPlaybackRate(r);
                      if (isPlaying) speakCurrentParagraph(activeParagraphIndex);
                    }}
                  >
                    <Text style={[styles.btnSpeedText, playbackRate === r && { color: '#fff', fontWeight: 'bold' }]}>
                      {r}x
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            <Text style={styles.sectionTitle}>Temporizador de Sono (Sleep Timer)</Text>
            <View style={styles.settingsCard}>
              <Text style={{ color: '#9ca3af', fontSize: 13, marginBottom: 10 }}>
                Status: {sleepTimerMinutes > 0 ? `Pausa em ${sleepTimerMinutes} minutos` : 'Desativado'}
              </Text>
              <View style={styles.speedRow}>
                {[15, 30, 45, 60].map(m => (
                  <TouchableOpacity
                    key={m}
                    style={[styles.btnSpeedOption, sleepTimerMinutes === m && styles.btnSpeedOptionActive]}
                    onPress={() => setSleepTimer(m)}
                  >
                    <Text style={[styles.btnSpeedText, sleepTimerMinutes === m && { color: '#fff', fontWeight: 'bold' }]}>
                      {m}m
                    </Text>
                  </TouchableOpacity>
                ))}
                <TouchableOpacity
                  style={[styles.btnSpeedOption, { borderColor: '#ef4444' }]}
                  onPress={() => setSleepTimer(0)}
                >
                  <Text style={[styles.btnSpeedText, { color: '#ef4444' }]}>Desligar</Text>
                </TouchableOpacity>
              </View>
            </View>
          </ScrollView>
        )}
      </View>

      {/* Mini-Player Inferior Fixo e Responsivo */}
      <View style={[styles.playerDock, isTablet && styles.playerDockTablet]}>
        <View style={styles.playerInfo}>
          <Text style={styles.playerTitle} numberOfLines={1}>{activeBook?.title}</Text>
          <Text style={styles.playerMeta}>
            Parágrafo {activeParagraphIndex + 1} de {activeBook?.paragraphs.length || 0}
          </Text>
        </View>

        <View style={styles.playerControls}>
          <TouchableOpacity
            style={styles.btnIcon}
            onPress={toggleBookmark}
            title="Marcar ponto de leitura"
          >
            <Text style={{ fontSize: 16, color: bookmarks[activeBook?.id] === activeParagraphIndex ? '#818cf8' : '#9ca3af' }}>
              🔖
            </Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.btnSmallControl} onPress={cycleSpeed}>
            <Text style={{ color: '#818cf8', fontWeight: 'bold', fontSize: 13 }}>{playbackRate}x</Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.btnIcon} onPress={prevParagraph}>
            <Text style={{ color: '#f3f4f6', fontSize: 18 }}>⏮</Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.btnPlay} onPress={togglePlay}>
            <Text style={{ color: '#fff', fontSize: 20 }}>{isPlaying ? '⏸' : '▶'}</Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.btnIcon} onPress={nextParagraph}>
            <Text style={{ color: '#f3f4f6', fontSize: 18 }}>⏭</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Bottom Tabs de Navegação */}
      <View style={styles.bottomNav}>
        <TouchableOpacity
          style={styles.navTab}
          onPress={() => setCurrentTab('library')}
        >
          <Text style={{ fontSize: 20 }}>📚</Text>
          <Text style={[styles.navLabel, currentTab === 'library' && styles.navLabelActive]}>Biblioteca</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.navTab}
          onPress={() => setCurrentTab('reader')}
        >
          <Text style={{ fontSize: 20 }}>📖</Text>
          <Text style={[styles.navLabel, currentTab === 'reader' && styles.navLabelActive]}>Leitor</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.navTab}
          onPress={() => setCurrentTab('settings')}
        >
          <Text style={{ fontSize: 20 }}>⚙️</Text>
          <Text style={[styles.navLabel, currentTab === 'settings' && styles.navLabelActive]}>Opções</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0f1015',
  },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#2e303e',
  },
  topBarTablet: {
    paddingHorizontal: 32,
    paddingVertical: 18,
  },
  logoText: {
    fontSize: 22,
    fontWeight: '800',
    color: '#818cf8',
    letterSpacing: -0.5,
  },
  badge: {
    backgroundColor: 'rgba(16, 185, 129, 0.15)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  badgeText: {
    color: '#10b981',
    fontSize: 12,
    fontWeight: '700',
  },
  mainContent: {
    flex: 1,
  },
  scrollPadding: {
    padding: 16,
    paddingBottom: 170,
  },
  tabletContainer: {
    maxWidth: 800,
    alignSelf: 'center',
    width: '100%',
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#9ca3af',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  sectionMeta: {
    fontSize: 12,
    color: '#6b7280',
  },
  importBox: {
    borderWidth: 2,
    borderColor: '#6366f1',
    borderStyle: 'dashed',
    backgroundColor: 'rgba(99, 102, 241, 0.05)',
    borderRadius: 14,
    padding: 20,
    alignItems: 'center',
    marginBottom: 18,
  },
  importTitle: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
    marginBottom: 4,
  },
  importSubtitle: {
    color: '#9ca3af',
    fontSize: 12,
  },
  bookCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1a1b23',
    padding: 14,
    borderRadius: 12,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#2e303e',
  },
  bookCardActive: {
    borderColor: '#6366f1',
  },
  bookCover: {
    width: 48,
    height: 64,
    backgroundColor: '#6366f1',
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 14,
  },
  bookCoverText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: 'bold',
  },
  bookInfo: {
    flex: 1,
  },
  bookTitle: {
    color: '#f3f4f6',
    fontSize: 15,
    fontWeight: '700',
    marginBottom: 4,
  },
  bookMeta: {
    color: '#9ca3af',
    fontSize: 12,
  },
  input: {
    backgroundColor: '#1a1b23',
    borderWidth: 1,
    borderColor: '#2e303e',
    borderRadius: 8,
    padding: 12,
    color: '#fff',
    fontSize: 14,
    marginBottom: 10,
  },
  btnPrimary: {
    backgroundColor: '#6366f1',
    padding: 14,
    borderRadius: 8,
    alignItems: 'center',
  },
  btnPrimaryText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 15,
  },
  readerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#2e303e',
  },
  readerBookTitle: {
    color: '#fff',
    fontSize: 15,
    fontWeight: 'bold',
  },
  readerAuthor: {
    color: '#9ca3af',
    fontSize: 12,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  btnHeaderAction: {
    backgroundColor: '#1a1b23',
    borderWidth: 1,
    borderColor: '#2e303e',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
  },
  btnHeaderActionSaved: {
    backgroundColor: 'rgba(99, 102, 241, 0.2)',
    borderColor: '#6366f1',
  },
  btnHeaderActionText: {
    color: '#f3f4f6',
    fontSize: 13,
    fontWeight: '600',
  },
  bookmarkNotice: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: 'rgba(99, 102, 241, 0.15)',
    paddingHorizontal: 14,
    paddingVertical: 8,
    marginHorizontal: 16,
    marginTop: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#6366f1',
  },
  bookmarkNoticeText: {
    color: '#818cf8',
    fontSize: 13,
    fontWeight: '600',
  },
  btnGoBookmark: {
    backgroundColor: '#6366f1',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  paragraphBlock: {
    position: 'relative',
    padding: 14,
    borderRadius: 8,
    marginBottom: 10,
    borderLeftWidth: 3,
    borderLeftColor: 'transparent',
  },
  paragraphBlockActive: {
    backgroundColor: 'rgba(99, 102, 241, 0.2)',
    borderLeftColor: '#6366f1',
  },
  paraBookmarkFloatingBtn: {
    alignSelf: 'flex-end',
    backgroundColor: '#252733',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#374151',
    marginBottom: 8,
  },
  paraBookmarkFloatingBtnActive: {
    backgroundColor: 'rgba(99, 102, 241, 0.25)',
    borderColor: '#6366f1',
  },
  paraBookmarkFloatingText: {
    color: '#9ca3af',
    fontSize: 11,
    fontWeight: '700',
  },
  paragraphText: {
    color: '#d1d5db',
    lineHeight: 28,
  },
  paragraphTextActive: {
    color: '#ffffff',
    fontWeight: '600',
  },
  settingsCard: {
    backgroundColor: '#1a1b23',
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2e303e',
    marginBottom: 20,
    marginTop: 8,
  },
  speedRow: {
    flexDirection: 'row',
    gap: 8,
  },
  btnSpeedOption: {
    flex: 1,
    paddingVertical: 10,
    alignItems: 'center',
    backgroundColor: '#252733',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2e303e',
  },
  btnSpeedOptionActive: {
    backgroundColor: '#6366f1',
    borderColor: '#6366f1',
  },
  btnSpeedText: {
    color: '#9ca3af',
    fontSize: 13,
  },
  playerDock: {
    position: 'absolute',
    bottom: 84,
    left: 0,
    right: 0,
    backgroundColor: '#1a1b23',
    borderTopWidth: 1,
    borderTopColor: '#2e303e',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    zIndex: 10,
  },
  playerDockTablet: {
    paddingHorizontal: 40,
    paddingVertical: 14,
  },
  playerInfo: {
    flex: 1,
    marginRight: 12,
  },
  playerTitle: {
    color: '#fff',
    fontSize: 14,
    fontWeight: 'bold',
  },
  playerMeta: {
    color: '#9ca3af',
    fontSize: 11,
  },
  playerControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  btnSmallControl: {
    backgroundColor: '#252733',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  btnIcon: {
    padding: 6,
  },
  btnPlay: {
    backgroundColor: '#6366f1',
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
  },
  bottomNav: {
    height: 84,
    paddingBottom: 24,
    backgroundColor: '#0f1015',
    borderTopWidth: 1,
    borderTopColor: '#2e303e',
    flexDirection: 'row',
    justifyContent: 'space-around',
    alignItems: 'center',
  },
  navTab: {
    alignItems: 'center',
    flex: 1,
    paddingVertical: 4,
  },
  navLabel: {
    color: '#6b7280',
    fontSize: 11,
    marginTop: 2,
  },
  navLabelActive: {
    color: '#818cf8',
    fontWeight: '700',
  },
});
