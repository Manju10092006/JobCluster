// A minimal, deterministic text PDF with a correct cross-reference table.
function makePdf(lines, ...followingPages) {
    const pages = [lines, ...followingPages];
    const pageObjectId = index => 4 + 2 * index;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [' + pages.map((_, i) => pageObjectId(i) + ' 0 R').join(' ') +
            '] /Count ' + pages.length + ' >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
    ];
    pages.forEach((page, index) => {
        const operators = page.map(line => '(' + line + ') Tj T*').join('\n');
        const stream = 'BT /F1 12 Tf 14 TL 60 730 Td\n' + operators + '\nET\n';
        objects.push(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
                (pageObjectId(index) + 1) + ' 0 R >>',
            '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream'
        );
    });
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, i) => {
        const offset = Buffer.byteLength(pdf);
        pdf += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
        return offset;
    });
    const xref = Buffer.byteLength(pdf);
    pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' +
        offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
        'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    return Buffer.from(pdf);
}

module.exports = { makePdf };
