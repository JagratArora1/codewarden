// TypeScript rule tests for packages/core/rules/semgrep/javascript.yml: typed Express handlers
// in the style of OWASP Juice Shop. Deliberately vulnerable sample code: never run it.
import type { NextFunction, Request, Response } from 'express';
import { readFileSync } from 'node:fs';
import * as libxml from 'libxmljs2';
import { models } from './models';

export function searchProducts() {
  return (req: Request, res: Response, next: NextFunction) => {
    const criteria: string = (req.query.q as string) ?? '';
    // ruleid: codewarden.javascript.sql-injection, codewarden.javascript.sql-string-concatenation
    models.sequelize.query(`SELECT * FROM Products WHERE name LIKE '%${criteria}%'`)
      .then(([products]: any) => res.json(products))
      .catch((error: Error) => next(error));
  };
}

export function searchProductsSafely() {
  return (req: Request, res: Response, next: NextFunction) => {
    // ok: codewarden.javascript.sql-injection
    models.sequelize.query('SELECT * FROM Products WHERE name LIKE :q', {
      replacements: { q: `%${String(req.query.q)}%` },
    });
    res.end();
  };
}

export function serveFile() {
  return (req: Request, res: Response) => {
    const file = req.params.file as string;
    // ruleid: codewarden.javascript.path-traversal
    const content = readFileSync('ftp/' + file, 'utf8');
    res.json({ length: content.length });
  };
}

export function uploadXml() {
  return (req: Request, res: Response) => {
    const data = (req.body as Buffer).toString();
    // ruleid: codewarden.javascript.xxe-libxml-noent
    const doc = libxml.parseXml(data, { noblanks: true, noent: true, nocdata: true });
    res.json({ name: doc.root()?.name() });
  };
}

export function redirect() {
  return (req: Request, res: Response) => {
    const target = req.query.to as string;
    // ruleid: codewarden.javascript.open-redirect
    res.redirect(target);
  };
}

export function redirectHome() {
  return (req: Request, res: Response) => {
    // ok: codewarden.javascript.open-redirect
    res.redirect('/');
  };
}
