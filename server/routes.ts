import type { Express } from "express";
import type { Server } from "http";
import { storage } from "./storage";
import { api } from "@shared/routes";
import { z } from "zod";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {

  // Address Lookup Proxy
  app.get(api.address.lookup.path, async (req, res) => {
    try {
      const { postcode, housenumber, houseletter, addition } = req.query;
      
      const cleanPostcode = String(postcode).replace(/\s/g, '').toUpperCase();
      const num = String(housenumber);
      
      // 1. Locatieserver search to get adresseerbaarobject_id
      const searchParams = new URLSearchParams({
        fq: `type:adres AND postcode:${cleanPostcode} AND huisnummer:${num}`,
        rows: '1',
        fl: 'adresseerbaarobject_id,straatnaam,huisnummer,postcode,woonplaatsnaam,woningtype,bouwjaar,oppervlakte,gebruiksdoel'
      });
      
      if (houseletter) {
        searchParams.set('fq', searchParams.get('fq') + ` AND huisletter:${houseletter}`);
      }
      if (addition) {
        searchParams.set('fq', searchParams.get('fq') + ` AND huisnummertoevoeging:${addition}`);
      }

      const searchUrl = `https://api.pdok.nl/bzk/locatieserver/search/v3_1/free?${searchParams.toString()}`;
      const searchRes = await fetch(searchUrl);
      const searchData = await searchRes.json();

      if (!searchData.response?.docs?.length) {
        return res.status(404).json({ message: "Adres niet gevonden" });
      }

      const doc = searchData.response.docs[0];
      const objectId = doc.adresseerbaarobject_id;

      let area = doc.oppervlakte;
      let usage = doc.gebruiksdoel;
      let year = doc.bouwjaar;
      let pandId = null;

      // 2. BAG OGC Verblijfsobject to get more detailed area/usage and find pandId
      if (objectId) {
        const vboUrl = `https://api.pdok.nl/kadaster/bag/ogc/v2/collections/verblijfsobject/items?identificatie=${objectId}&limit=1&f=json`;
        const vboRes = await fetch(vboUrl);
        const vboData = await vboRes.json();
        
        if (vboData.features?.[0]) {
          const props = vboData.features[0].properties;
          area = props.oppervlakte || area;
          usage = props.gebruiksdoel || usage;
          
          // Find pand link in links or within properties if OGC API version differs
          const pandLink = vboData.features[0].links?.find((l: any) => l.rel === 'related' && l.href.includes('/pand/'));
          if (pandLink) {
            const parts = pandLink.href.split('/');
            pandId = parts[parts.length - 1].split('?')[0]; // Handle potential query params
          } else if (props.pand_identificatie) {
            pandId = props.pand_identificatie;
          }
        }
      }

      // 3. BAG OGC Pand to get definitive bouwjaar
      if (pandId) {
        // First try direct items endpoint
        const pandUrl = `https://api.pdok.nl/kadaster/bag/ogc/v2/collections/pand/items?identificatie=${pandId}&limit=1&f=json`;
        const pandRes = await fetch(pandUrl);
        const pandData = await pandRes.json();
        
        if (pandData.features?.[0]?.properties?.oorspronkelijkBouwjaar) {
          year = pandData.features[0].properties.oorspronkelijkBouwjaar;
        } else {
          // Fallback to direct ID fetch if collection query fails
          const directPandUrl = `https://api.pdok.nl/kadaster/bag/ogc/v2/collections/pand/items/${pandId}?f=json`;
          const directRes = await fetch(directPandUrl);
          if (directRes.ok) {
            const directData = await directRes.json();
            if (directData.properties?.oorspronkelijkBouwjaar) {
              year = directData.properties.oorspronkelijkBouwjaar;
            }
          }
        }
      }

      const response = {
        street: doc.straatnaam,
        number: String(doc.huisnummer),
        postcode: doc.postcode,
        city: doc.woonplaatsnaam,
        year: year ? Number(year) : undefined,
        area: area ? Number(area) : undefined,
        usage: Array.isArray(usage) ? usage.join(', ') : usage,
        type: doc.woningtype,
      };

      res.json(response);

    } catch (error) {
      console.error('PDOK API Error:', error);
      res.status(500).json({ message: "Fout bij ophalen adresgegevens" });
    }
  });

  // Create Request Endpoint
  app.post(api.requests.create.path, async (req, res) => {
    try {
      const input = api.requests.create.input.parse(req.body);
      const request = await storage.createRequest(input);
      res.status(201).json(request);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      res.status(500).json({ message: "Interne server fout" });
    }
  });

  return httpServer;
}
