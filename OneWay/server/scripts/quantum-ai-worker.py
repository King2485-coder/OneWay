"""Restricted document/image worker. JSON stdin; no shell, agent tools, or arbitrary file operations."""
import json, os, re, sys, subprocess, zipfile
from pathlib import Path
from xml.sax.saxutils import escape


def extract(path):
    p = Path(path)
    if p.stat().st_size > 5 * 1024 * 1024: raise ValueError('File is too large')
    ext = p.suffix.lower()
    if ext == '.docx':
        with zipfile.ZipFile(p) as archive:
            items = archive.infolist()
            if len(items) > 2000 or sum(i.file_size for i in items) > 30 * 1024 * 1024: raise ValueError('Document is too large to unpack')
            if any(i.flag_bits & 1 for i in items): raise ValueError('Encrypted documents are not supported')
        from docx import Document
        d = Document(p)
        parts = [p.text for p in d.paragraphs]
        parts += [' | '.join(c.text for c in row.cells) for t in d.tables for row in t.rows]
        text = '\n'.join(parts)
    elif ext == '.pdf':
        from pypdf import PdfReader
        d = PdfReader(p)
        if d.is_encrypted: raise ValueError('Unlock the PDF before attaching it')
        if len(d.pages) > 40: raise ValueError('Use a document with 40 pages or fewer')
        text = '\n\n'.join(page.extract_text() or '' for page in d.pages)
    elif ext in ('.txt', '.md'):
        text = p.read_text(encoding='utf-8-sig')
        if '\x00' in text: raise ValueError('This is not a text document')
    else: raise ValueError('Unsupported document type')
    if not text.strip(): raise ValueError('No readable text found. Scanned PDFs need OCR before attaching.')
    if len(text) > 20000: raise ValueError('Choose a shorter document (up to 20,000 text characters)')
    return text.strip()


def render(data):
    title, text, out = data['title'], data['text'], Path(data['output'])
    lines = text.splitlines()
    if lines and re.sub(r'^#+\s*', '', lines[0]).strip() == title.strip(): text = '\n'.join(lines[1:])
    if data['format'] == 'docx':
        from docx import Document
        from docx.shared import Inches, Pt
        d = Document(); section = d.sections[0]
        section.top_margin = section.bottom_margin = Inches(.8)
        d.styles['Normal'].font.name = 'Arial'; d.styles['Normal'].font.size = Pt(11)
        d.add_heading(title, 0)
        for line in text.splitlines():
            if not line.strip(): continue
            heading = re.match(r'^(#{1,3})\s+(.*)', line)
            if heading: d.add_heading(heading[2], len(heading[1])); continue
            bullet = re.match(r'^\s*[-*]\s+(.*)', line)
            d.add_paragraph(bullet[1] if bullet else line, style='List Bullet' if bullet else None)
        d.save(out)
    elif data['format'] == 'pdf':
        from reportlab.lib.styles import getSampleStyleSheet
        from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.ttfonts import TTFont
        styles = getSampleStyleSheet()
        font = Path('/System/Library/Fonts/Supplemental/Arial.ttf')
        if font.exists():
            pdfmetrics.registerFont(TTFont('OneWayText', str(font)))
            for style in styles.byName.values(): style.fontName = 'OneWayText'
        story = [Paragraph(escape(title), styles['Title']), Spacer(1, 14)]
        for line in text.splitlines():
            if not line.strip(): story.append(Spacer(1, 8)); continue
            h = re.match(r'^(#{1,3})\s+(.*)', line)
            story.append(Paragraph(escape(h[2] if h else line), styles['Heading'+str(len(h[1]))] if h else styles['BodyText']))
            story.append(Spacer(1, 5))
        SimpleDocTemplate(str(out), title=title, author='OneWay AI', topMargin=48, bottomMargin=48).build(story)
    else: out.write_text(text, encoding='utf-8')
    return {'ok': True}


def image(data):
    from PIL import Image
    source = data.get('source')
    width = height = 512
    if source:
        with Image.open(source) as im:
            if im.width * im.height > 16_000_000: raise ValueError('Choose a smaller image')
            scale = min(1, 512 / max(im.size))
            width, height = (max(128, int(n * scale) // 16 * 16) for n in im.size)
            im.verify()
    binary = Path(data['bin']) / ('mflux-generate-flux2-edit' if source else 'mflux-generate-flux2')
    command = [str(binary), '--model', data['modelPath'], '--base-model', 'flux2-klein-4b', '-q', '8', '--prompt', data['prompt'], '--steps', '4', '--width', str(width), '--height', str(height), '--no-exif', '--output', data['output']]
    if source: command += ['--image-paths', source]
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'TMPDIR') if k in os.environ}
    env.update(HF_HUB_OFFLINE='1', PYTHONUTF8='1')
    subprocess.run(command, check=True, timeout=540, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    with Image.open(data['output']) as im: im.verify()
    return {'ok': True}


def main():
    data = json.load(sys.stdin)
    if data['action'] == 'extract': result = {'text': extract(data['source'])}
    elif data['action'] == 'render': result = render(data)
    elif data['action'] == 'image': result = image(data)
    elif data['action'] == 'verify_image':
        from PIL import Image
        with Image.open(data['source']) as im:
            if im.width * im.height > 16_000_000: raise ValueError('Choose a smaller image')
            im.verify()
        result = {'ok': True}
    else: raise ValueError('Unsupported tool')
    print(json.dumps(result))

if __name__ == '__main__':
    try: main()
    except ValueError as error: print(json.dumps({'error': str(error)[:180]})); sys.exit(1)
    except Exception: print(json.dumps({'error': 'The file could not be processed. Try a different file or a shorter request.'})); sys.exit(1)
