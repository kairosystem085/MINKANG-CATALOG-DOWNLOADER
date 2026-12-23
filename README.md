# MINKANG Catalog Downloader

Aplicativo independente para organizar e baixar materiais publicamente acessíveis do catálogo Yupoo Minkang.

## Objetivos do MVP
- Descobrir categorias, subcategorias e álbuns públicos.
- Baixar imagens em qualidade original quando o próprio site disponibilizar a URL original.
- Evitar duplicatas e permitir retomar trabalhos interrompidos.
- Gerar ZIPs por lote e manter histórico/relatórios.
- Não contornar login, senha, CAPTCHA ou qualquer controle de acesso.

## Execução

```bash
npm install
npm start
```

Configure `DATA_DIR` para um diretório persistente (Railway Volume recomendado). O app escuta em `PORT`.

> O crawler inicial é experimental: valide primeiro uma categoria pequena e revise o relatório antes de iniciar uma coleta ampla.
