"""Faithful Markdown -> DOCX export for the Transactions in GIS manuscript.
No content rewriting; preserves headings, paragraphs, inline emphasis, tables and lists.
"""
import os, re, sys, zipfile
from xml.sax.saxutils import escape

W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'


def math_to_text(s):
    """Render simple LaTeX math as readable Unicode text for Word submission."""
    s = s.replace('\\left', '').replace('\\right', '').replace('\\!', '')
    s = re.sub(r'\\(?:t?frac)\{([^{}]+)\}\{([^{}]+)\}', r'(\1/\2)', s)
    s = s.replace('\\mathrm{', '').replace('\\text{', '').replace('\\qquad', '    ')
    s = s.replace('\\cdot', '·').replace('\\times', '×').replace('\\div', '÷')
    s = s.replace('\\approx', '≈').replace('\\le', '≤').replace('\\ge', '≥')
    s = s.replace('\\ne', '≠').replace('\\oplus', '⊕').replace('\\ll', '≪')
    s = s.replace('\\hat{', '').replace('\\bar{', '')
    s = s.replace('\\,', ' ').replace('\\;', ' ').replace('\\\\', ' ')
    s = s.replace('\\sigma', 'σ').replace('\\tau', 'τ').replace('\\theta', 'θ')
    s = s.replace('\\lambda', 'λ').replace('\\phi', 'φ').replace('\\Delta', 'Δ')
    s = s.replace('\\nabla', '∇').replace('\\min', 'min').replace('\\max', 'max')
    s = s.replace('\\cup', '∪').replace('\\in', '∈').replace('\\pmod', 'mod')
    s = s.replace('\\O', 'O').replace('\\circ', '°').replace('\\dots', '...')
    s = re.sub(r'\\(begin|end|tag|overrightarrow|overline|mathcal|mathbb|mathbf|langle|rangle)\{[^}]*\}', '', s)
    s = s.replace('\\{', '{').replace('\\}', '}').replace('\\&', '&').replace('\\mid', '|')
    s = re.sub(r'\\[A-Za-z]+', '', s)
    s = s.replace('{', '').replace('}', '').replace('_', '').replace('$', '')
    s = re.sub(r'\s+', ' ', s).strip()
    return s


def runs(text):
    """Convert inline markdown marks to w:r elements, rendering math readably."""
    if '$' in text:
        text = re.sub(r'\$([^$]+)\$', lambda m: math_to_text(m.group(1)), text)
        text = text.replace('$$', '')
    out = []
    # tokenize: **bold**, *italic*, `code`
    pat = re.compile(r'(\*\*.+?\*\*|\*.+?\*|`[^`]+`)')
    pos = 0
    for m in pat.finditer(text):
        if m.start() > pos:
            out.append(('', text[pos:m.start()]))
        tok = m.group()
        if tok.startswith('**') and tok.endswith('**'):
            out.append(('b', tok[2:-2]))
        elif tok.startswith('`') and tok.endswith('`'):
            out.append(('c', tok[1:-1]))
        else:
            out.append(('i', tok[1:-1]))
        pos = m.end()
    if pos < len(text):
        out.append(('', text[pos:]))
    xml = []
    for style, s in out:
        rpr = ''
        if style == 'b':
            rpr = '<w:rPr><w:b/><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/></w:rPr>'
        elif style == 'i':
            rpr = '<w:rPr><w:i/><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/></w:rPr>'
        elif style == 'c':
            rpr = '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>'
        else:
            rpr = '<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/></w:rPr>'
        xml.append('<w:r>%s<w:t xml:space="preserve">%s</w:t></w:r>' % (rpr, escape(s)))
    return ''.join(xml) or '<w:r><w:t></w:t></w:r>'


def para(text, style=None, space_after=120):
    ppr = '<w:pPr>'
    if style:
        ppr += '<w:pStyle w:val="%s"/>' % style
    ppr += '<w:spacing w:after="%d" w:line="276" w:lineRule="auto"/>' % space_after
    ppr += '</w:pPr>'
    return '<w:p>%s%s</w:p>' % (ppr, runs(text))


def table(rows):
    ncols = max(len(r) for r in rows)
    colw = max(700, 9000 // ncols)
    cells = []
    for r in rows:
        cs = []
        for c in r:
            cs.append('<w:tc><w:tcPr><w:tcW w:w="%d" w:type="dxa"/></w:tcPr>'
                      '<w:p><w:pPr><w:spacing w:after="40"/></w:pPr>%s</w:p></w:tc>' % (colw, runs(c)))
        cells.append('<w:tr>%s</w:tr>' % ''.join(cs))
    grid = ''.join('<w:gridCol w:w="%d"/>' % colw for _ in range(ncols))
    return ('<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/>'
            '<w:tblBorders>'
            '<w:top w:val="single" w:sz="8" w:space="0" w:color="000000"/>'
            '<w:bottom w:val="single" w:sz="8" w:space="0" w:color="000000"/>'
            '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="999999"/>'
            '</w:tblBorders></w:tblPr>'
            '<w:tblGrid>' + grid + '</w:tblGrid>'
            + ''.join(cells) + '</w:tbl>')


def split_row(line):
    parts = [p.strip() for p in line.strip().strip('|').split('|')]
    return [re.sub(r':?-+:?', '', p).strip() if set(p) <= set(':- ') else p for p in parts]


def convert(md_path, docx_path):
    lines = open(md_path, encoding='utf-8').read().splitlines()
    body = []
    i = 0
    while i < len(lines):
        l = lines[i].rstrip()
        if not l.strip() or l.strip() == '---':
            i += 1
            continue
        # table block
        if l.lstrip().startswith('|'):
            rows = []
            while i < len(lines) and lines[i].lstrip().startswith('|'):
                cells = [c.strip() for c in lines[i].strip().strip('|').split('|')]
                if not all(set(c) <= set(':- ') for c in cells):
                    rows.append(cells)
                i += 1
            if rows:
                body.append(table(rows))
            continue
        if l.strip() == '$$':
            eq = []
            i += 1
            while i < len(lines) and lines[i].strip() != '$$':
                eq.append(lines[i].strip())
                i += 1
            i += 1
            body.append(para(math_to_text(' '.join(eq))))
            continue
        if l.strip().startswith('$$') and l.strip().endswith('$$'):
            body.append(para(math_to_text(l.strip().strip('$'))))
            i += 1
            continue
        m = re.match(r'^(#{1,3})\s+(.*)$', l)
        if m:
            lvl = len(m.group(1))
            body.append(para(m.group(2), style='Heading%d' % lvl, space_after=160))
            i += 1
            continue
        if re.match(r'^\s*[-*]\s+', l):
            body.append(para('• ' + re.sub(r'^\s*[-*]\s+', '', l), space_after=80))
            i += 1
            continue
        body.append(para(l.strip()))
        i += 1

    styles = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="%s">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimSun"/><w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="160"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="100"/></w:pPr><w:rPr><w:b/><w:i/><w:sz w:val="24"/></w:rPr></w:style>
</w:styles>''' % W

    document = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<w:document xmlns:w="%s"><w:body>%s'
                '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
                '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>'
                '</w:sectPr></w:body></w:document>') % (W, ''.join(body))

    content_types = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>'''
    rels = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>'''
    doc_rels = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>'''

    with zipfile.ZipFile(docx_path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', content_types)
        z.writestr('_rels/.rels', rels)
        z.writestr('word/document.xml', document)
        z.writestr('word/styles.xml', styles)
        z.writestr('word/_rels/document.xml.rels', doc_rels)
    print('wrote', docx_path, os.path.getsize(docx_path), 'bytes,', len(body), 'blocks')


if __name__ == '__main__':
    convert(sys.argv[1], sys.argv[2])
